/**
 * Decompression-bomb guard for uploaded .xlsx workbooks.
 *
 * An .xlsx is a zip. exceljs's `wb.xlsx.load` inflates every entry into memory before any
 * of our row caps apply, so a 2 MB upload (the compressed-size limit every route already
 * enforces) can still expand to gigabytes inside the Lambda. This check runs BEFORE the
 * workbook is handed to exceljs:
 *
 *  1. Read the zip central directory (the same entry list exceljs's zip reader uses) and
 *     refuse an absurd entry count or a declared uncompressed total over the bound.
 *  2. The declared sizes are attacker-controlled, so then inflate each entry with a hard
 *     output cap (node:zlib `maxOutputLength`) and count the real bytes. Nothing is kept;
 *     at most MAX_WORKBOOK_UNCOMPRESSED_BYTES is ever allocated.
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
const U32_MAX = 0xffffffff;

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

/** Number.MAX_SAFE_INTEGER-safe 64-bit little-endian read (sizes past 2^53 are refused). */
function readU64(buf: Buffer, at: number): number | null {
  const v = buf.readBigUInt64LE(at);
  return v > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(v);
}

interface CentralEntry {
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

/** Find the end-of-central-directory record and return the directory's offset + size. */
function locateCentralDirectory(buf: Buffer): { offset: number; size: number } | null {
  // EOCD is 22 bytes plus an optional comment of up to 65535 bytes, at the very end.
  const minStart = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= minStart; i--) {
    if (buf.readUInt32LE(i) !== SIG_EOCD) continue;
    let size = buf.readUInt32LE(i + 12);
    let offset = buf.readUInt32LE(i + 16);
    if (size === U32_MAX || offset === U32_MAX) {
      // Zip64: the locator sits immediately before the EOCD record.
      const loc = i - 20;
      if (loc < 0 || buf.readUInt32LE(loc) !== SIG_ZIP64_EOCD_LOCATOR) return null;
      const recAt = readU64(buf, loc + 8);
      if (recAt === null || recAt + 56 > buf.length) return null;
      if (buf.readUInt32LE(recAt) !== SIG_ZIP64_EOCD) return null;
      const s = readU64(buf, recAt + 40);
      const o = readU64(buf, recAt + 48);
      if (s === null || o === null) return null;
      size = s;
      offset = o;
    }
    if (offset + size > buf.length) return null;
    return { offset, size };
  }
  return null;
}

/** Walk the central directory. Returns null on a malformed directory. */
function readCentralDirectory(
  buf: Buffer,
  dir: { offset: number; size: number },
): CentralEntry[] | 'too-many' | null {
  const entries: CentralEntry[] = [];
  const end = dir.offset + dir.size;
  let p = dir.offset;
  while (p < end) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== SIG_CENTRAL) return null;
    if (entries.length >= MAX_WORKBOOK_ZIP_ENTRIES) return 'too-many';
    const method = buf.readUInt16LE(p + 10);
    let compressedSize = buf.readUInt32LE(p + 20);
    let uncompressedSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    let localHeaderOffset = buf.readUInt32LE(p + 42);
    const extraStart = p + 46 + nameLen;
    const next = extraStart + extraLen + commentLen;
    if (next > end) return null;
    // Zip64 extended information extra field (0x0001): present fields appear in a fixed
    // order, and only for the header values that were saturated to 0xFFFFFFFF.
    if (
      uncompressedSize === U32_MAX ||
      compressedSize === U32_MAX ||
      localHeaderOffset === U32_MAX
    ) {
      let q = extraStart;
      let found = false;
      while (q + 4 <= extraStart + extraLen) {
        const id = buf.readUInt16LE(q);
        const len = buf.readUInt16LE(q + 2);
        if (id === 0x0001) {
          let r = q + 4;
          const take = (): number | null => {
            if (r + 8 > q + 4 + len) return null;
            const v = readU64(buf, r);
            r += 8;
            return v;
          };
          if (uncompressedSize === U32_MAX) {
            const v = take();
            if (v === null) return null;
            uncompressedSize = v;
          }
          if (compressedSize === U32_MAX) {
            const v = take();
            if (v === null) return null;
            compressedSize = v;
          }
          if (localHeaderOffset === U32_MAX) {
            const v = take();
            if (v === null) return null;
            localHeaderOffset = v;
          }
          found = true;
          break;
        }
        q += 4 + len;
      }
      if (!found) return null;
    }
    entries.push({ method, compressedSize, uncompressedSize, localHeaderOffset });
    p = next;
  }
  return entries;
}

/**
 * Check an uploaded workbook's zip structure before it is parsed. Call it AFTER the
 * compressed-size limit and any legacy-.xls / CSV sniffs, and BEFORE `wb.xlsx.load`.
 */
export function checkWorkbookZip(bytes: Buffer): WorkbookZipCheck {
  if (bytes.length < 22) return { ok: false, kind: 'unreadable' };
  const dir = locateCentralDirectory(bytes);
  if (!dir) return { ok: false, kind: 'unreadable' };
  const entries = readCentralDirectory(bytes, dir);
  if (entries === 'too-many') return tooManyEntries();
  if (!entries) return { ok: false, kind: 'unreadable' };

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
      return { ok: false, kind: 'unreadable' };
    }
    const dataStart = at + 30 + bytes.readUInt16LE(at + 26) + bytes.readUInt16LE(at + 28);
    const dataEnd = dataStart + e.compressedSize;
    if (dataEnd > bytes.length) return { ok: false, kind: 'unreadable' };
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
        return { ok: false, kind: 'unreadable' };
      }
    } else {
      // exceljs's zip reader handles only stored and deflate entries.
      return { ok: false, kind: 'unreadable' };
    }
    if (actual > MAX_WORKBOOK_UNCOMPRESSED_BYTES) return tooLarge();
  }
  return { ok: true, entries: entries.length, uncompressedBytes: actual };
}
