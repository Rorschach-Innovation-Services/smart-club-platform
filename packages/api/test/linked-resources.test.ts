/**
 * Linked secrets in a deployed function come from SST's encrypted link file, not the plain env
 * (env.ts `linkedResources` / `linkedSecret`). The file format is the one the `sst` SDK reads:
 * AES-256-GCM, a zero nonce, the 16-byte tag at the end, JSON inside.
 */
import { createCipheriv, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { strict as assert } from 'node:assert';
import { afterEach, describe, test } from 'node:test';

const {
  LinkedResourceError,
  fromSstResource,
  linkedResources,
  linkedSecret,
  resetLinkedResourcesForTests,
} = await import('../src/env.js');
const { linkKeyring } = await import('../src/link-keys.js');

const dir = mkdtempSync(path.join(tmpdir(), 'sst-link-'));

/** Write an SST link file holding `data`; returns the env a deployed function would see. */
function linkFile(data: unknown, name = 'resource.enc'): NodeJS.ProcessEnv {
  const key = randomBytes(32);
  const cipher = createCipheriv('aes-256-gcm', key, Buffer.alloc(12, 0));
  const body = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  const file = path.join(dir, name);
  writeFileSync(file, Buffer.concat([body, cipher.getAuthTag()]));
  return { SST_KEY: key.toString('base64'), SST_KEY_FILE: file };
}

const A = 'a'.repeat(64);

afterEach(() => resetLinkedResourcesForTests());

describe('linked secrets in a deployed function', () => {
  test('are read from the link file when no env var or SST_RESOURCE_ copy exists', () => {
    const env = linkFile({
      MedicoachSyncKeys: { type: 'sst.sst.Secret', value: '{"t1":{"kid":"k","secret":"s"}}' },
      SquadLinkKeys: { type: 'sst.sst.Secret', value: `k1:${A}` },
    });
    assert.equal(
      fromSstResource('MedicoachSyncKeys', 'value', env),
      '{"t1":{"kid":"k","secret":"s"}}',
    );
    assert.equal(
      linkedSecret('MEDICOACH_SYNC_KEYS', 'MedicoachSyncKeys', env),
      '{"t1":{"kid":"k","secret":"s"}}',
    );
    const ring = linkKeyring('squad', env);
    assert.equal(ring.current?.kid, 'k1');
  });

  test('the env var still overrides (tests, the local stack), then SST_RESOURCE_ (sst shell)', () => {
    const env = linkFile({ SyncRefPepper: { value: 'from-file' } });
    assert.equal(
      linkedSecret('SYNC_REF_PEPPER', 'SyncRefPepper', { ...env, SYNC_REF_PEPPER: 'x' }),
      'x',
    );
    assert.equal(
      linkedSecret('SYNC_REF_PEPPER', 'SyncRefPepper', {
        ...env,
        SST_RESOURCE_SyncRefPepper: JSON.stringify({ value: 'from-shell' }),
      }),
      'from-shell',
    );
    assert.equal(linkedSecret('SYNC_REF_PEPPER', 'SyncRefPepper', env), 'from-file');
  });

  test('an empty linked secret is unset, silently', () => {
    const env = linkFile({ DocRequestLinkKeys: { value: '' } });
    const errors: string[] = [];
    const real = console.error;
    console.error = (line: string) => errors.push(line);
    try {
      assert.equal(linkedSecret('DOC_REQUEST_LINK_KEYS', 'DocRequestLinkKeys', env), '');
    } finally {
      console.error = real;
    }
    assert.deepEqual(errors, []);
  });

  test('a secret the function does not link is logged once per cold start, then unset', () => {
    const env = linkFile({ Other: { value: 'v' } });
    const errors: string[] = [];
    const real = console.error;
    console.error = (line: string) => errors.push(line);
    try {
      assert.equal(linkedSecret('SQUAD_LINK_KEYS', 'SquadLinkKeys', env), '');
      assert.equal(linkedSecret('SQUAD_LINK_KEYS', 'SquadLinkKeys', env), '');
    } finally {
      console.error = real;
    }
    assert.equal(errors.length, 1);
    assert.match(errors[0], /sst-secret-not-linked/);
    assert.match(errors[0], /SquadLinkKeys/);
    assert.doesNotMatch(errors[0], /value/);
  });

  test('a link file that cannot be decrypted throws, never reads as "no secrets"', () => {
    const env = linkFile({ SquadLinkKeys: { value: `k1:${A}` } }, 'bad.enc');
    const wrongKey = { ...env, SST_KEY: randomBytes(32).toString('base64') };
    const real = console.error;
    console.error = () => {};
    try {
      assert.throws(() => linkedResources(wrongKey), LinkedResourceError);
      assert.throws(
        () => linkedSecret('SQUAD_LINK_KEYS', 'SquadLinkKeys', wrongKey),
        LinkedResourceError,
      );
      assert.throws(
        () =>
          linkedResources({ SST_KEY: env.SST_KEY, SST_KEY_FILE: path.join(dir, 'missing.enc') }),
        LinkedResourceError,
      );
    } finally {
      console.error = real;
    }
  });

  test('outside a deployed function there is no link file and nothing is logged', () => {
    assert.equal(linkedResources({}), null);
    assert.equal(linkedSecret('SQUAD_LINK_KEYS', 'SquadLinkKeys', {}), '');
  });
});
