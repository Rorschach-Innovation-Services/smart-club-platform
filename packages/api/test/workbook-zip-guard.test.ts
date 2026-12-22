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
