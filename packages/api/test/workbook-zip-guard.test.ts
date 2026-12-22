/**
 * workbook-zip-guard — the decompression-bomb check every signed-in .xlsx upload runs
 * before exceljs inflates it. Crafted zips are built by hand so the declared sizes in the
 * central directory can be made to lie.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ExcelJS from 'exceljs';
import {
  checkWorkbookZip,
  MAX_WORKBOOK_UNCOMPRESSED_BYTES,
  MAX_WORKBOOK_ZIP_ENTRIES,
} from '../src/workbook-zip-guard.js';
import { makeZip } from './zip-fixture.js';

const OVER = MAX_WORKBOOK_UNCOMPRESSED_BYTES + 1024 * 1024;

describe('checkWorkbookZip', () => {
  test('the downloadable roster template passes', async () => {
    const bytes = await readFile(new URL('../../../public/roster-template.xlsx', import.meta.url));
    const check = checkWorkbookZip(bytes);
    assert.equal(check.ok, true);
    if (check.ok) assert.ok(check.entries > 5 && check.uncompressedBytes > 0);
  });

  test('a normal exceljs-written workbook passes', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Players');
    ws.addRow(['First name', 'Surname', 'ID number']);
    for (let i = 0; i < 500; i++) ws.addRow([`Name${i}`, `Surname${i}`, `${9000000000000 + i}`]);
    const bytes = Buffer.from(await wb.xlsx.writeBuffer());
    assert.equal(checkWorkbookZip(bytes).ok, true);
  });

  test('a small zip whose declared total is over the bound is refused', () => {
    const bomb = makeZip([{ name: 'xl/worksheets/sheet1.xml', data: Buffer.alloc(OVER) }]);
    assert.ok(bomb.length < 100 * 1024, `crafted bomb is small (${bomb.length} bytes)`);
    const check = checkWorkbookZip(bomb);
    assert.equal(check.ok, false);
    assert.equal(!check.ok && check.kind, 'expands-too-large');
    assert.match(!check.ok && 'message' in check ? check.message : '', /expands to more than 25MB/);
  });

  test('a bomb that LIES about its size in the headers is still refused', () => {
    const bomb = makeZip([
      { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
      { name: 'xl/worksheets/sheet1.xml', data: Buffer.alloc(OVER), declaredSize: 100 },
    ]);
    const check = checkWorkbookZip(bomb);
    assert.equal(check.ok, false);
    assert.equal(!check.ok && check.kind, 'expands-too-large');
  });

  test('many entries that each stay small but together exceed the bound are refused', () => {
    const parts = Array.from({ length: 30 }, (_, i) => ({
      name: `xl/worksheets/sheet${i}.xml`,
      data: Buffer.alloc(1024 * 1024),
      declaredSize: 10,
    }));
    const check = checkWorkbookZip(makeZip(parts));
    assert.equal(!check.ok && check.kind, 'expands-too-large');
  });

  test('an absurd entry count is refused', () => {
    const parts = Array.from({ length: MAX_WORKBOOK_ZIP_ENTRIES + 1 }, (_, i) => ({
      name: `p${i}`,
      data: Buffer.alloc(0),
      method: 0 as const,
    }));
    const check = checkWorkbookZip(makeZip(parts));
    assert.equal(!check.ok && check.kind, 'too-many-entries');
  });

  test('a stored (uncompressed) entry counts at its real size', () => {
    const check = checkWorkbookZip(makeZip([{ name: 'a', data: Buffer.alloc(4096), method: 0 }]));
    assert.deepEqual(check, { ok: true, entries: 1, uncompressedBytes: 4096 });
  });

  describe('structures on which two zip readers could disagree are refused', () => {
    const UNREADABLE = { ok: false, kind: 'unreadable' };
    const base = () =>
      makeZip([
        { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
        { name: 'xl/workbook.xml', data: Buffer.from('<workbook/>') },
      ]);
    const eocdAt = (zip: Buffer) => zip.length - 22;

    test('the unmodified fixture passes (control)', () => {
      assert.equal(checkWorkbookZip(base()).ok, true);
    });

    test('bytes prepended before the zip (JSZip would rebase every offset)', () => {
      // A small honest-looking directory up front, a bomb the offsets resolve to only
      // after rebasing: any prepended data at all is refused.
      const zip = Buffer.concat([Buffer.alloc(64, 0x41), base()]);
      assert.deepEqual(checkWorkbookZip(zip), UNREADABLE);
      // Prepended AND the directory offset shifted to match: still refused, because the
      // local headers then sit where no entry says they are.
      const shifted = Buffer.from(zip);
      shifted.writeUInt32LE(shifted.readUInt32LE(eocdAt(shifted) + 16) + 64, eocdAt(shifted) + 16);
      assert.deepEqual(checkWorkbookZip(shifted), UNREADABLE);
    });

    test('the EOCD entry count differs from the entries walked', () => {
      const zip = base();
      zip.writeUInt16LE(1, eocdAt(zip) + 8);
      zip.writeUInt16LE(1, eocdAt(zip) + 10);
      assert.deepEqual(checkWorkbookZip(zip), UNREADABLE);
    });

    test('the directory is not followed directly by the EOCD record', () => {
      const zip = base();
      const at = eocdAt(zip);
      const gapped = Buffer.concat([zip.subarray(0, at), Buffer.alloc(8), zip.subarray(at)]);
      assert.deepEqual(checkWorkbookZip(gapped), UNREADABLE);
      // ...nor may the declared directory size stop short of it.
      const short = base();
      short.writeUInt32LE(short.readUInt32LE(eocdAt(short) + 12) - 46, eocdAt(short) + 12);
      assert.deepEqual(checkWorkbookZip(short), UNREADABLE);
    });

    test('bytes after the EOCD record, or a comment length that does not match', () => {
      assert.deepEqual(checkWorkbookZip(Buffer.concat([base(), Buffer.alloc(4)])), UNREADABLE);
      const zip = base();
      zip.writeUInt16LE(10, eocdAt(zip) + 20);
      assert.deepEqual(checkWorkbookZip(zip), UNREADABLE);
    });

    test('duplicate entry names', () => {
      const zip = makeZip([
        { name: 'xl/workbook.xml', data: Buffer.from('<a/>') },
        { name: 'xl/workbook.xml', data: Buffer.from('<b/>') },
      ]);
      assert.deepEqual(checkWorkbookZip(zip), UNREADABLE);
    });

    const sentinels: Array<[string, number, 16 | 32]> = [
      ['disk number', 4, 16],
      ['disk with the directory start', 6, 16],
      ['entries on this disk', 8, 16],
      ['total entries', 10, 16],
      ['directory size', 12, 32],
      ['directory offset', 16, 32],
    ];
    for (const [field, offset, bits] of sentinels) {
      test(`a Zip64 sentinel in the EOCD ${field}`, () => {
        const zip = base();
        if (bits === 16) zip.writeUInt16LE(0xffff, eocdAt(zip) + offset);
        else zip.writeUInt32LE(0xffffffff, eocdAt(zip) + offset);
        assert.deepEqual(checkWorkbookZip(zip), UNREADABLE);
      });
    }

    for (const [field, offset] of [
      ['compressed size', 20],
      ['uncompressed size', 24],
      ['local header offset', 42],
    ] as const) {
      test(`a Zip64 sentinel in an entry's ${field}`, () => {
        const zip = base();
        const dirOffset = zip.readUInt32LE(eocdAt(zip) + 16);
        zip.writeUInt32LE(0xffffffff, dirOffset + offset);
        assert.deepEqual(checkWorkbookZip(zip), UNREADABLE);
      });
    }

    test('a Zip64 EOCD locator in front of the EOCD record', () => {
      const zip = base();
      const at = eocdAt(zip);
      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(0x07064b50, 0);
      const withLocator = Buffer.concat([zip.subarray(0, at), locator, zip.subarray(at)]);
      // Grow the declared directory size so the directory still "ends" at the EOCD.
      const eocd = withLocator.length - 22;
      withLocator.writeUInt32LE(withLocator.readUInt32LE(eocd + 12) + 20, eocd + 12);
      assert.deepEqual(checkWorkbookZip(withLocator), UNREADABLE);
    });
  });

  test('non-zip and truncated input is unreadable, never a crash', () => {
    assert.deepEqual(checkWorkbookZip(Buffer.from('not a workbook')), {
      ok: false,
      kind: 'unreadable',
    });
    const zip = makeZip([{ name: 'a', data: Buffer.alloc(1000, 1) }]);
    assert.deepEqual(checkWorkbookZip(zip.subarray(0, zip.length - 10)), {
      ok: false,
      kind: 'unreadable',
    });
    // Directory points past the end of the file.
    const bad = Buffer.from(zip);
    bad.writeUInt32LE(0x7fffffff, bad.length - 6);
    assert.deepEqual(checkWorkbookZip(bad), { ok: false, kind: 'unreadable' });
  });
});
