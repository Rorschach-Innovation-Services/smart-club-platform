/**
 * Decompression-bomb guard for uploaded .xlsx workbooks.
 *
 * An .xlsx is a zip. exceljs's `wb.xlsx.load` (JSZip underneath) inflates every entry into
 * memory before any of our row caps apply, so a 2 MB upload (the compressed-size limit every
 * route already enforces) can still expand to gigabytes inside the Lambda. This check runs
 * BEFORE the workbook is handed to exceljs:
 *
 *  1. Read the zip central directory and refuse an absurd entry count or a declared
 *     uncompressed total over the bound.
 *  2. The declared sizes are attacker-controlled, so then inflate each entry with a hard
 *     output cap (node:zlib `maxOutputLength`) and count the real bytes. Nothing is kept;
 *     at most MAX_WORKBOOK_UNCOMPRESSED_BYTES is ever allocated.
 *
 * The check is only sound if it reads EXACTLY the entries JSZip will inflate, so any
 * structure on which two zip readers could disagree is refused as unreadable rather than
 * interpreted (a real workbook never has any of it):
 *  - Zip64 in any form (locator, record, an EOCD field or entry field at its 0xFFFF /
 *    0xFFFFFFFF sentinel). JSZip switches to Zip64 on more triggers than a size field, and
 *    a workbook under the 2 MB upload limit never needs it.
 *  - Data prepended before the zip or between the directory and the EOCD record (JSZip
 *    rebases every offset when it finds such bytes): the EOCD must sit exactly at
 *    directory offset + size, and the comment must run exactly to the end of the file.
 *  - A second EOCD signature after the real one (JSZip takes the LAST signature found).
 *  - Multi-disk archives, an EOCD entry count that differs from the entries walked, or
 *    duplicate entry names.
 *
 * No dependency beyond node:zlib. Anything that is not a readable stored/deflate zip comes
 * back as `unreadable`, which each route maps to its existing "unable to read" answer.
 */
import { inflateRawSync } from 'node:zlib';

/** Total uncompressed bytes a workbook may expand to. A 500-row roster is well under 1 MB. */
export const MAX_WORKBOOK_UNCOMPRESSED_BYTES = 25 * 1024 * 1024;

/** Zip entries a workbook may hold. A normal workbook has 10–40; hundreds of sheets is odd. */
export const MAX_WORKBOOK_ZIP_ENTRIES = 1000;

export type WorkbookZipCheck =
  | { ok: true; entries: number; uncompressedBytes: number }
  | { ok: false; kind: 'unreadable' }
  | { ok: false; kind: 'too-many-entries' | 'expands-too-large'; message: string };

const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD_LOCATOR = 0x07064b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const U16_MAX = 0xffff;
const U32_MAX = 0xffffffff;
const EOCD_LEN = 22;

const UNREADABLE: WorkbookZipCheck = { ok: false, kind: 'unreadable' };

const tooLarge = (): WorkbookZipCheck => ({
  ok: false,
  kind: 'expands-too-large',
  message: `the workbook expands to more than ${MAX_WORKBOOK_UNCOMPRESSED_BYTES / (1024 * 1024)}MB when opened — remove unused sheets, images or formatting and upload it again`,
});

const tooManyEntries = (): WorkbookZipCheck => ({
  ok: false,
  kind: 'too-many-entries',
  message: `the workbook holds more than ${MAX_WORKBOOK_ZIP_ENTRIES} internal parts — remove unused sheets and upload it again`,
});

interface CentralEntry {
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

/** Last index of a 4-byte little-endian signature, scanning the whole buffer (as JSZip does). */
function lastIndexOfSig(buf: Buffer, sig: number): number {
  const needle = Buffer.alloc(4);
  needle.writeUInt32LE(sig, 0);
  return buf.lastIndexOf(needle);
}

interface Eocd {
  dirOffset: number;
  dirSize: number;
  records: number;
}

/** The classic end-of-central-directory record, or null on anything ambiguous. */
function readEocd(buf: Buffer): Eocd | null {
  // JSZip uses the LAST EOCD signature in the file; so do we, and it must be a whole record
  // whose comment runs exactly to the end (nothing trails it, no second signature after it).
  const at = lastIndexOfSig(buf, SIG_EOCD);
  if (at < 0 || at + EOCD_LEN > buf.length) return null;
  const diskNumber = buf.readUInt16LE(at + 4);
  const dirDisk = buf.readUInt16LE(at + 6);
  const recordsOnDisk = buf.readUInt16LE(at + 8);
  const records = buf.readUInt16LE(at + 10);
  const dirSize = buf.readUInt32LE(at + 12);
  const dirOffset = buf.readUInt32LE(at + 16);
  const commentLen = buf.readUInt16LE(at + 20);
  if (at + EOCD_LEN + commentLen !== buf.length) return null;
  if ([diskNumber, dirDisk, recordsOnDisk, records].includes(U16_MAX)) return null;
  if (dirSize === U32_MAX || dirOffset === U32_MAX) return null;
  if (diskNumber !== 0 || dirDisk !== 0 || recordsOnDisk !== records) return null;
  // No prepended or interleaved bytes: the directory ends exactly where the EOCD starts.
  // That also leaves no room for a Zip64 record or locator before the EOCD; a locator
  // signature in the 20 bytes the spec reserves for it is refused all the same. (The
  // signatures are not searched for elsewhere: compressed data can hold them by chance,
  // and JSZip only looks for Zip64 structures when an EOCD field is at a sentinel, which
  // is refused above.)
  if (dirOffset + dirSize !== at) return null;
  if (at >= 20 && buf.readUInt32LE(at - 20) === SIG_ZIP64_EOCD_LOCATOR) return null;
  if (dirSize >= 56 && buf.readUInt32LE(dirOffset) === SIG_ZIP64_EOCD) return null;
  return { dirOffset, dirSize, records };
}

/** Walk the central directory. Returns null on a malformed or ambiguous directory. */
function readCentralDirectory(buf: Buffer, eocd: Eocd): CentralEntry[] | 'too-many' | null {
  const entries: CentralEntry[] = [];
  const names = new Set<string>();
  const end = eocd.dirOffset + eocd.dirSize;
  let p = eocd.dirOffset;
  while (p < end) {
    if (p + 46 > end || buf.readUInt32LE(p) !== SIG_CENTRAL) return null;
    if (entries.length >= MAX_WORKBOOK_ZIP_ENTRIES) return 'too-many';
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const uncompressedSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localHeaderOffset = buf.readUInt32LE(p + 42);
    const next = p + 46 + nameLen + extraLen + commentLen;
    if (next > end) return null;
    // A Zip64 sentinel on an entry: refuse rather than parse the extra field.
    if ([compressedSize, uncompressedSize, localHeaderOffset].includes(U32_MAX)) return null;
    const name = buf.toString('latin1', p + 46, p + 46 + nameLen);
    if (names.has(name)) return null;
    names.add(name);
    entries.push({ method, compressedSize, uncompressedSize, localHeaderOffset });
    p = next;
  }
  if (p !== end) return null;
  if (entries.length !== eocd.records) return null;
  return entries;
}

/**
 * Check an uploaded workbook's zip structure before it is parsed. Call it AFTER the
 * compressed-size limit and any legacy-.xls / CSV sniffs, and BEFORE `wb.xlsx.load`.
 */
export function checkWorkbookZip(bytes: Buffer): WorkbookZipCheck {
  if (bytes.length < EOCD_LEN) return UNREADABLE;
  const eocd = readEocd(bytes);
  if (!eocd) return UNREADABLE;
  // Refuse an absurd count before walking anything.
  if (eocd.records > MAX_WORKBOOK_ZIP_ENTRIES) return tooManyEntries();
  const entries = readCentralDirectory(bytes, eocd);
  if (entries === 'too-many') return tooManyEntries();
  if (!entries) return UNREADABLE;

  // Cheap first pass on the declared sizes (an honest bomb stops here).
  let declared = 0;
  for (const e of entries) {
    declared += e.uncompressedSize;
    if (declared > MAX_WORKBOOK_UNCOMPRESSED_BYTES) return tooLarge();
  }

  // Declared sizes can lie: inflate each entry under a hard cap and count the real bytes.
  let actual = 0;
  for (const e of entries) {
    const at = e.localHeaderOffset;
    if (at + 30 > bytes.length || bytes.readUInt32LE(at) !== SIG_LOCAL) {
      return UNREADABLE;
    }
    const dataStart = at + 30 + bytes.readUInt16LE(at + 26) + bytes.readUInt16LE(at + 28);
    const dataEnd = dataStart + e.compressedSize;
    if (dataEnd > bytes.length) return UNREADABLE;
    const remaining = MAX_WORKBOOK_UNCOMPRESSED_BYTES - actual;
    if (e.method === 0) {
      actual += e.compressedSize;
    } else if (e.method === 8) {
      try {
        actual += inflateRawSync(bytes.subarray(dataStart, dataEnd), {
          // One byte over the remaining budget is enough to know the bound is broken.
          maxOutputLength: remaining + 1,
        }).length;
      } catch (err) {
        if (
          err instanceof RangeError ||
          (err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE'
        ) {
          return tooLarge();
        }
        return UNREADABLE;
      }
    } else {
      // exceljs's zip reader handles only stored and deflate entries.
      return UNREADABLE;
    }
    if (actual > MAX_WORKBOOK_UNCOMPRESSED_BYTES) return tooLarge();
  }
  return { ok: true, entries: entries.length, uncompressedBytes: actual };
}
