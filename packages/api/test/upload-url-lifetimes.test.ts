/**
 * Every presigned upload issuer signs for at most UPLOAD_URL_MAX_SECONDS (src/upload-limits.ts):
 * tenant erasure waits out that bound before its final check, so a longer-lived URL could land
 * a file after the fence lifted. This reads the source: a new issuer with a literal lifetime, or
 * one that names an unlisted constant, fails here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import {
  SCOUT_PRESIGN_SECONDS,
  TUTORIAL_PART_URL_SECONDS,
  UPLOAD_URL_MAX_SECONDS,
} from '../src/upload-limits.js';

const SRC = new URL('../src/', import.meta.url).pathname;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sources(path.join(dir, e.name))
      : e.name.endsWith('.ts')
        ? [path.join(dir, e.name)]
        : [],
  );
}

interface Issuer {
  at: string;
  kind: 'PUT' | 'POST' | 'PART' | 'GET' | 'unknown';
  expiry: string | null;
  assetsBucket: boolean;
}

function issuers(): Issuer[] {
  const out: Issuer[] = [];
  for (const file of sources(SRC)) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/getSignedUrl\(|createPresignedPost\(/g)) {
      const call = text.slice(m.index!, text.indexOf(');', m.index!));
      const kind = m[0].startsWith('createPresignedPost')
        ? 'POST'
        : /UploadPartCommand/.test(call)
          ? 'PART'
          : /PutObjectCommand/.test(call)
            ? 'PUT'
            : /GetObjectCommand/.test(call)
              ? 'GET'
              : 'unknown';
      const expiry = /(?:expiresIn|Expires):\s*([^,}\s]+)/.exec(call)?.[1] ?? null;
      const line = text.slice(0, m.index!).split('\n').length;
      out.push({
        at: `${path.relative(SRC, file)}:${line}`,
        kind,
        expiry,
        assetsBucket: /Bucket:\s*TUTORIALS_BUCKET/.test(call),
      });
    }
  }
  return out;
}

test('the shared constants keep their order', () => {
  assert.ok(SCOUT_PRESIGN_SECONDS <= UPLOAD_URL_MAX_SECONDS);
  assert.ok(UPLOAD_URL_MAX_SECONDS > 0);
});

test('every presigned upload signs for at most UPLOAD_URL_MAX_SECONDS', () => {
  const all = issuers();
  assert.ok(all.filter((i) => i.kind !== 'GET').length >= 8, 'the scan still sees the issuers');
  const unknown = all.filter((i) => i.kind === 'unknown').map((i) => i.at);
  assert.deepEqual(unknown, [], `presign calls of an unknown kind: ${unknown.join(', ')}`);
  const allowed: Record<string, number> = {
    UPLOAD_URL_MAX_SECONDS,
    SCOUT_PRESIGN_SECONDS,
  };
  const bad = all
    .filter((i) => i.kind === 'PUT' || i.kind === 'POST' || i.kind === 'PART')
    .filter((i) => {
      // The one exception: tutorial video parts, in the public assets bucket erasure never reads.
      if (i.kind === 'PART') return !(i.assetsBucket && i.expiry === 'TUTORIAL_PART_URL_SECONDS');
      return !(i.expiry && i.expiry in allowed && allowed[i.expiry] <= UPLOAD_URL_MAX_SECONDS);
    })
    .map((i) => `${i.at} (${i.kind}, expiry ${i.expiry ?? 'unset'})`);
  assert.deepEqual(bad, [], `upload issuers past the bound: ${bad.join('; ')}`);
  assert.ok(TUTORIAL_PART_URL_SECONDS > UPLOAD_URL_MAX_SECONDS, 'the exemption is real');
});
