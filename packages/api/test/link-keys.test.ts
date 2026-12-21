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
const legacyMod = await import('../src/link-legacy.js');
const script = await import('../scripts/set-legacy-link-cutoff.js');
const regLinks = await import('../src/reg-links.js');
const signup = await import('../src/signup-links.js');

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

describe('the stored legacy cutoff (link-legacy.ts)', () => {
  const legacyTok = () => reports.signReportLinkToken(report, LEGACY, keys.EMPTY_KEYRING);
  const verify = (tok: string, r: ReturnType<typeof ring>, refusedAfterMs?: number) =>
    reports.verifyReportLinkToken(tok, LEGACY, NOW, r, refusedAfterMs).ok;

  test('a passed cutoff refuses legacy links of a keyed kind, and counts it', () => {
    assert.equal(verify(legacyTok(), ring(`k1:${A}`), NOW - 1), false);
    assert.equal(emf(keys.LINK_KEY_METRICS.legacyRefused).length, 1);
    assert.equal(verify(legacyTok(), ring(`k1:${A}`), NOW + 1), true, 'not yet passed');
    assert.equal(verify(legacyTok(), ring(`k1:${A}`)), true, 'no cutoff = off');
  });

  test('the cutoff never bites while the kind has no keyring (new links are still legacy)', () => {
    assert.equal(verify(legacyTok(), keys.EMPTY_KEYRING, NOW - 1), true);
  });

  test('keyed links ignore the cutoff', () => {
    const tok = reports.signReportLinkToken(report, LEGACY, ring(`k1:${A}`));
    assert.equal(verify(tok, ring(`k1:${A}`), NOW - 1), true);
  });

  test('parse: per kind, bad values dropped', () => {
    assert.deepEqual(
      legacyMod.parseLegacyCutoffs({
        refuseLegacyAfter: { squad: '2027-01-01T00:00:00.000Z', docreq: 'soon', capreport: '' },
      }),
      { squad: Date.parse('2027-01-01T00:00:00.000Z') },
    );
    assert.deepEqual(legacyMod.parseLegacyCutoffs(null), {});
  });

  test('an unreadable row is counted and treated as off, never thrown', async () => {
    const got = await legacyMod.legacyRefusedAfterMs('squad', async () => {
      throw new Error('ddb down');
    });
    assert.equal(got, undefined);
    assert.equal(emf(legacyMod.LINK_LEGACY_METRICS.unreadable).length, 1);
    assert.equal(await legacyMod.legacyRefusedAfterMs('squad', undefined), undefined);
  });
});

describe('verifyingKeyring: a malformed keyring degrades verification', () => {
  test('returns a no-key ring that still counts as keyed, and counts the fault', () => {
    const r = keys.verifyingKeyring('squad', { SQUAD_LINK_KEYS: 'k1:short' });
    assert.equal(r.current, null);
    assert.equal(r.byKid.size, 0);
    assert.equal(r.malformed, true);
    assert.equal(emf(keys.LINK_KEY_METRICS.keyringInvalid).length, 1);
    // Signing still refuses: sends must stop loudly.
    assert.throws(
      () => keys.linkKeyring('squad', { SQUAD_LINK_KEYS: 'k1:short' }),
      keys.LinkKeyConfigError,
    );
  });

  test('a malformed keyring keeps a passed legacy cutoff in force', () => {
    const r = keys.verifyingKeyring('capreport', { CAPTAINS_REPORT_LINK_KEYS: 'junk' });
    const tok = reports.signReportLinkToken(report, LEGACY, keys.EMPTY_KEYRING);
    assert.equal(reports.verifyReportLinkToken(tok, LEGACY, NOW, r).ok, true);
    assert.equal(reports.verifyReportLinkToken(tok, LEGACY, NOW, r, NOW - 1).ok, false);
  });
});

describe('scripts/set-legacy-link-cutoff.ts', () => {
  test('flags: one of --after / --clear with a known --kind; --list alone', () => {
    assert.deepEqual(script.parseLegacyCutoffArgs(['--list']), {
      list: true,
      clear: false,
      apply: false,
    });
    const a = script.parseLegacyCutoffArgs(['--kind=squad', '--after=2027-02-01', '--apply']);
    assert.equal(a.after, '2027-02-01T00:00:00.000Z');
    assert.throws(() => script.parseLegacyCutoffArgs(['--kind=other', '--clear']), /--kind/);
    assert.throws(() => script.parseLegacyCutoffArgs(['--kind=squad']), /exactly one/);
    assert.throws(
      () => script.parseLegacyCutoffArgs(['--kind=squad', '--after=2027-02-01', '--clear']),
      /exactly one/,
    );
    assert.throws(() => script.parseLegacyCutoffArgs(['--kind=squad', '--after=never']), /ISO/);
  });

  test('dry run writes nothing; --apply merges with the other kinds', async () => {
    let row: Record<string, unknown> | null = {
      refuseLegacyAfter: { docreq: '2027-01-01T00:00:00.000Z' },
    };
    const writes: unknown[] = [];
    const repo = {
      getLinkLegacyConfig: async () => row,
      putLinkLegacyConfig: async (c: Record<string, unknown>) => {
        writes.push(c);
        row = c;
      },
    };
    const log = () => {};
    const now = () => new Date('2026-12-20T00:00:00.000Z');
    const args = script.parseLegacyCutoffArgs(['--kind=squad', '--after=2027-02-01']);
    assert.equal(await script.runLegacyCutoff(args, { repo, log, now }), 0);
    assert.equal(writes.length, 0);
    await script.runLegacyCutoff({ ...args, apply: true }, { repo, log, now });
    assert.deepEqual(writes, [
      {
        refuseLegacyAfter: {
          squad: '2027-02-01T00:00:00.000Z',
          docreq: '2027-01-01T00:00:00.000Z',
        },
        refuseUnexpiringAfter: {},
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
    ]);
    const clear = script.parseLegacyCutoffArgs(['--kind=docreq', '--clear', '--apply']);
    await script.runLegacyCutoff(clear, { repo, log, now });
    assert.deepEqual((row as { refuseLegacyAfter: unknown }).refuseLegacyAfter, {
      squad: '2027-02-01T00:00:00.000Z',
    });
  });
});

describe('unexpiring registration / signup links: the stored cutoff (owner decision, Dec 2026)', () => {
  const CUT = Date.parse('2027-01-20T00:00:00.000Z');

  test('the row parses per kind; a bad value is dropped; absent = off', async () => {
    assert.deepEqual(
      legacyMod.parseUnexpiringCutoffs({
        refuseUnexpiringAfter: { registration: '2027-01-20T00:00:00.000Z', 'club-signup': 'nope' },
      }),
      { registration: CUT },
    );
    assert.deepEqual(legacyMod.parseUnexpiringCutoffs(null), {});
    assert.equal(await legacyMod.unexpiringRefusedAfterMs('registration', undefined), undefined);
    assert.equal(
      await legacyMod.unexpiringRefusedAfterMs('official-signup', async () => ({
        refuseUnexpiringAfter: { 'official-signup': '2027-01-20T00:00:00.000Z' },
      })),
      CUT,
    );
  });

  test('an unreadable row is counted and reads as off', async () => {
    const at = await legacyMod.unexpiringRefusedAfterMs('registration', async () => {
      throw new Error('ddb down');
    });
    assert.equal(at, undefined);
    assert.equal(emf('LinkLegacyConfigUnreadable').length, 1);
  });

  test('a legacy registration link works before the cutoff and is retired after it', () => {
    assert.equal(regLinks.regLinkExpired({}, CUT - 1, CUT), false);
    assert.equal(emf('RegLinkWithoutExpiry').length, 1);
    assert.equal(regLinks.regLinkExpired({}, CUT, CUT), 'retired');
    assert.equal(emf('RegLinkRetired').length, 1);
    // No cutoff stored: as before, never refused.
    assert.equal(regLinks.regLinkExpired({}, CUT + 1e12), false);
    // A link with its own expiry ignores the cutoff entirely.
    const own = Math.floor((CUT + 60_000) / 1000);
    assert.equal(regLinks.regLinkExpired({ expiresAt: own }, CUT + 1, CUT), false);
    assert.equal(regLinks.regLinkExpired({ expiresAt: own }, CUT + 120_000, CUT), 'expired');
  });

  test('the portal renews a legacy pointer once it is retired, never before', () => {
    assert.equal(regLinks.regLinkNeedsMint({ token: 't' }, CUT - 1, CUT), false);
    assert.equal(regLinks.regLinkNeedsMint({ token: 't' }, CUT, CUT), true);
    assert.equal(regLinks.regLinkNeedsMint({ token: 't' }, CUT + 1e12), false);
  });

  test("a legacy signup link is judged by its kind's cutoff once one is stored", () => {
    assert.equal(signup.signupLinkExpired({}, 'official-signup', CUT - 1, CUT), false);
    assert.equal(signup.signupLinkExpired({}, 'official-signup', CUT, CUT), true);
    assert.equal(emf('SignupLinkRetired').length, 1);
    // A legacy token WITH a createdAt is judged by the cutoff too, once one is stored: an old
    // one (createdAt + 30 days long past) works until the cutoff, then is refused.
    const old = new Date(CUT - 90 * 24 * 3600 * 1000).toISOString();
    assert.equal(signup.signupLinkExpired({ createdAt: old }, 'official-signup', CUT - 1), true);
    assert.equal(
      signup.signupLinkExpired({ createdAt: old }, 'official-signup', CUT - 1, CUT),
      false,
    );
    assert.equal(signup.signupLinkExpired({ createdAt: old }, 'official-signup', CUT, CUT), true);
    // A token minted with its own expiresAt ignores the cutoff.
    const own = Math.floor((CUT + 60_000) / 1000);
    assert.equal(
      signup.signupLinkExpired({ expiresAt: own }, 'official-signup', CUT + 1, CUT),
      false,
    );
  });

  test('the script: --in-days sets now + n days on the unexpiring family, other kinds kept', async () => {
    let row: Record<string, unknown> | null = {
      refuseLegacyAfter: { squad: '2027-02-01T00:00:00.000Z' },
      refuseUnexpiringAfter: { 'club-signup': '2027-03-01T00:00:00.000Z' },
    };
    const repo = {
      getLinkLegacyConfig: async () => row,
      putLinkLegacyConfig: async (c: Record<string, unknown>) => {
        row = c;
      },
    };
    const now = () => new Date('2026-12-21T00:00:00.000Z');
    const args = script.parseLegacyCutoffArgs(['--kind=registration', '--in-days=30', '--apply']);
    assert.equal(args.inDays, 30);
    await script.runLegacyCutoff(args, { repo, log: () => {}, now });
    assert.deepEqual(row, {
      refuseLegacyAfter: { squad: '2027-02-01T00:00:00.000Z' },
      refuseUnexpiringAfter: {
        registration: '2027-01-20T00:00:00.000Z',
        'club-signup': '2027-03-01T00:00:00.000Z',
      },
      updatedAt: '2026-12-21T00:00:00.000Z',
    });
    assert.throws(
      () => script.parseLegacyCutoffArgs(['--kind=registration', '--in-days=30', '--clear']),
      /exactly one/,
    );
    assert.throws(
      () => script.parseLegacyCutoffArgs(['--kind=registration', '--in-days=x']),
      /--in-days/,
    );
  });
});
