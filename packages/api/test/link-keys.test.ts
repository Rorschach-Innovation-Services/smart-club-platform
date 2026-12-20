/**
 * Key ids and per-kind keys for the signed public links (security plan Task 4.3, link-keys.ts):
 * legacy links without a kid still verify against the shared secret, keyed links verify only
 * against their own kind's keyring, rotation keeps the previous key verifying, and removing a
 * kid revokes its links.
 */
import { test, describe, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';

const keys = await import('../src/link-keys.js');
const reports = await import('../src/captains-reports.js');
const squad = await import('../src/squad-requests.js');
const docs = await import('../src/doc-requests.js');
const metrics = await import('../src/metrics.js');

const LEGACY = 'legacy-shared-captains-report-link-secret';
const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const NOW = 1_800_000_000_000;
const EXP = 1_800_000_600;
const ring = (raw: string, kind: 'capreport' | 'squad' | 'docreq' = 'capreport') =>
  keys.parseLinkKeys(raw, kind);
const report = { t: 'dolphins', r: 's~f~c', m: 'm1', e: EXP };

let lines: string[] = [];
const emf = (name: string) =>
  lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((r) => name in r);
beforeEach(() => {
  lines = [];
  metrics.setMetricSinkForTests((l) => lines.push(l));
});
after(() => metrics.setMetricSinkForTests(null));

describe('legacy links (no kid)', () => {
  test('an empty keyring signs the legacy two-part token, byte for byte as before', () => {
    const tok = reports.signReportLinkToken(report, LEGACY, keys.EMPTY_KEYRING);
    assert.equal(tok.split('.').length, 2);
    assert.equal(reports.verifyReportLinkToken(tok, LEGACY, NOW, keys.EMPTY_KEYRING).ok, true);
    assert.equal(emf(keys.LINK_KEY_METRICS.legacyAccepted).length, 0);
  });

  test('a legacy link still verifies against the shared secret once a keyring is set', () => {
    const tok = reports.signReportLinkToken(report, LEGACY, keys.EMPTY_KEYRING);
    const check = reports.verifyReportLinkToken(tok, LEGACY, NOW, ring(`k1:${A}`));
    assert.equal(check.ok, true);
    // Counted, so the owner can see when no legacy link is in use any more.
    assert.equal(emf(keys.LINK_KEY_METRICS.legacyAccepted).length, 1);
    assert.equal(emf(keys.LINK_KEY_METRICS.legacyAccepted)[0].LinkKind, 'capreport');
  });

  test('a legacy link signed with another secret is refused', () => {
    const tok = squad.signSquadLinkToken(
      { t: 'd', r: 'm', q: 'q', e: EXP },
      'other',
      keys.EMPTY_KEYRING,
    );
    assert.equal(squad.verifySquadLinkToken(tok, LEGACY, NOW, ring(`k1:${A}`, 'squad')).ok, false);
  });
});

describe('keyed links', () => {
  test('a keyring signs `<kid>.<payload>.<sig>` and it verifies', () => {
    const r = ring(`k1:${A}`);
    const tok = reports.signReportLinkToken(report, LEGACY, r);
    assert.equal(tok.split('.')[0], 'k1');
    const check = reports.verifyReportLinkToken(tok, LEGACY, NOW, r);
    assert.deepEqual(check, { ok: true, payload: report });
  });

  test('the shared secret alone does not verify a keyed link', () => {
    const tok = reports.signReportLinkToken(report, LEGACY, ring(`k1:${A}`));
    assert.equal(reports.verifyReportLinkToken(tok, LEGACY, NOW, keys.EMPTY_KEYRING).ok, false);
  });

  test('expiry still applies to a keyed link', () => {
    const r = ring(`k1:${A}`);
    const tok = docs.signDocRequestLinkToken({ t: 'd', q: 'req', e: EXP }, LEGACY, r);
    assert.equal(docs.verifyDocRequestLinkToken(tok, LEGACY, EXP * 1000, r).ok, true);
    assert.deepEqual(docs.verifyDocRequestLinkToken(tok, LEGACY, (EXP + 1) * 1000, r), {
      ok: false,
      reason: 'expired',
    });
  });

  test('swapping the kid breaks the signature (the kid is signed)', () => {
    const r = ring(`k1:${A},k2:${A}`);
    const tok = reports.signReportLinkToken(report, LEGACY, r);
    const swapped = tok.replace(/^k1\./, 'k2.');
    assert.equal(reports.verifyReportLinkToken(swapped, LEGACY, NOW, r).ok, false);
  });

  test('one kind’s key never verifies another kind’s link', () => {
    // Even with the SAME key material, the domains differ.
    const tok = squad.signSquadLinkToken(
      { t: 'd', r: 'm', q: 'q', e: EXP },
      LEGACY,
      ring(`k1:${A}`, 'squad'),
    );
    assert.equal(reports.verifyReportLinkToken(tok, LEGACY, NOW, ring(`k1:${A}`)).ok, false);
    assert.equal(
      docs.verifyDocRequestLinkToken(tok, LEGACY, NOW, ring(`k1:${A}`, 'docreq')).ok,
      false,
    );
  });

  test('a tampered or malformed token is refused', () => {
    const r = ring(`k1:${A}`);
    const tok = reports.signReportLinkToken(report, LEGACY, r);
    assert.equal(reports.verifyReportLinkToken(`${tok}x`, LEGACY, NOW, r).ok, false);
    assert.equal(reports.verifyReportLinkToken(`${tok}.x`, LEGACY, NOW, r).ok, false);
    assert.equal(reports.verifyReportLinkToken('k1..', LEGACY, NOW, r).ok, false);
    assert.equal(reports.verifyReportLinkToken('', LEGACY, NOW, r).ok, false);
  });
});

describe('rotation and revocation', () => {
  test('current + next: the first key signs, both verify', () => {
    const before = ring(`k1:${A}`);
    const adding = ring(`k1:${A},k2:${B}`);
    const flipped = ring(`k2:${B},k1:${A}`);
    const old = reports.signReportLinkToken(report, LEGACY, before);
    // Step 1: k2 added second. k1 still signs; old links verify.
    assert.equal(reports.signReportLinkToken(report, LEGACY, adding).split('.')[0], 'k1');
    assert.equal(reports.verifyReportLinkToken(old, LEGACY, NOW, adding).ok, true);
    // Step 2: k2 moved first. New links carry k2; links signed with k1 still verify.
    const fresh = reports.signReportLinkToken(report, LEGACY, flipped);
    assert.equal(fresh.split('.')[0], 'k2');
    assert.equal(reports.verifyReportLinkToken(old, LEGACY, NOW, flipped).ok, true);
    assert.equal(reports.verifyReportLinkToken(fresh, LEGACY, NOW, flipped).ok, true);
  });

  test('removing a kid revokes every link it signed, and is counted', () => {
    const old = reports.signReportLinkToken(report, LEGACY, ring(`k1:${A}`));
    const revoked = ring(`k2:${B}`);
    assert.deepEqual(reports.verifyReportLinkToken(old, LEGACY, NOW, revoked), {
      ok: false,
      reason: 'invalid',
    });
    assert.equal(emf(keys.LINK_KEY_METRICS.unknownKid).length, 1);
  });

  test('rotating the shared secret revokes legacy links', () => {
    const old = reports.signReportLinkToken(report, LEGACY, keys.EMPTY_KEYRING);
    assert.equal(reports.verifyReportLinkToken(old, 'rotated', NOW, ring(`k1:${A}`)).ok, false);
  });
});

describe('keyring configuration', () => {
  test('malformed values throw instead of falling back to the shared secret', () => {
    for (const raw of [
      'k1',
      `:${A}`,
      'k1:short',
      `bad kid:${A}`,
      `k1:${A},k1:${B}`,
      `a:${A},b:${A},c:${A},d:${A}`,
    ]) {
      assert.throws(() => keys.parseLinkKeys(raw, 'squad'), keys.LinkKeyConfigError, raw);
    }
  });

  test('blank is no keyring', () => {
    assert.equal(keys.parseLinkKeys('  ', 'squad').current, null);
    assert.equal(keys.parseLinkKeys(undefined, 'squad').current, null);
  });

  test('each kind reads its own variable, then its linked SST secret', () => {
    const env = {
      CAPTAINS_REPORT_LINK_KEYS: `r1:${A}`,
      SST_RESOURCE_SquadLinkKeys: JSON.stringify({ value: `s1:${B}` }),
    } as NodeJS.ProcessEnv;
    assert.equal(keys.linkKeyring('capreport', env).current?.kid, 'r1');
    assert.equal(keys.linkKeyring('squad', env).current?.kid, 's1');
    assert.equal(keys.linkKeyring('docreq', env).current, null);
  });
});
