/**
 * Every key type has an erasure decision. This reads the key builders in src/keys.ts (the only
 * place a table key is built) and fails when one has no entry in DECISIONS below, so a branch
 * that adds a row type must say whether tenant erasure (repo.collectTenantErasure) removes it,
 * and how, or why it is kept. For an `erased` decision it also checks the claim against the
 * source: the named collector must be called by collectTenantErasure (or be one of the other
 * erasure steps), and its body must build that key, its list key, or the whole partition the key
 * lives in. A new builder, or a collector that stops reaching its partition, fails here.
 *
 * Uploads (S3) are not table keys: the prefixes erasure purges are pinned by the erasure tests
 * (signup-erasure-race, scouting, erasure-uploads).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as K from '../src/keys.js';

type Decision =
  /** Removed by tenant erasure, found by this function (see the file comment). */
  | { erased: string }
  /** Not removed by tenant erasure, on purpose. */
  | { kept: string }
  /** Not a row key: a gsi1 attribute pair, a list/partition helper or a constant. */
  | { helper: string };

const GSI = { helper: 'gsi1 attributes or list partition: rides on a row decided elsewhere' };
const PART = { helper: 'partition / list / prefix helper used by the collectors' };
const STEP = 'tenant-erasure.ts member step (eraseMembers: deleteUser / putUser)';

const DECISIONS: Record<string, Decision> = {
  // ── Constants and formatting helpers ──
  AUDIT_KEY_ID_MAX_BYTES: { helper: 'constant' },
  OPERATORS_GSI1PK: { helper: 'constant (operators are platform-wide, not tenant data)' },
  encodeAuditKeyPart: { helper: 'escaping helper' },
  auditKeyId: { helper: 'escaping helper' },
  auditMonthOf: { helper: 'date helper' },
  auditActorPointerPrefix: PART,
  auditClubPointerPrefix: PART,
  auditEntityPointerPrefix: PART,
  tenantErasurePrefix: PART,
  tenantsListGsi1pk: GSI,
  tenantConfigGsi1: GSI,

  // ── Tenant root partition `TENANT#<t>` ──
  tenantConfigKey: { erased: 'collectTenantErasure' },
  tenantPublicAddressKey: { erased: 'collectTenantErasure' },
  exportLogKey: { erased: 'listExportLogKeys' },
  exportLogsListKey: PART,
  playerEraseLogKey: { erased: 'listPlayerEraseLogKeys' },
  playerEraseLogsListKey: PART,
  officialEraseLogKey: { erased: 'listOfficialEraseLogKeys' },
  officialEraseLogsListKey: PART,
  venueKey: { erased: 'listVenueKeys' },
  venuesListKey: PART,
  mcAwaitKey: { erased: 'listMcConsoleKeys' },
  mcAwaitListKey: PART,
  mcReconKey: { erased: 'listMcConsoleKeys' },
  mcReconLockKey: { erased: 'listMcConsoleKeys' },
  // The fence (#56) is deleted last, by runTenantErasure, once nothing else is left.
  tenantErasingKey: { erased: 'clearTenantErasing' },

  // ── Club partitions ──
  clubKey: { erased: 'collectTenantErasure' },
  clubGsi1: GSI,
  clubsListGsi1pk: GSI,
  clubInviteKey: { erased: 'listClubInviteKeys' },
  playerKey: { erased: 'collectTenantErasure' },
  playersListKey: PART,
  clearanceKey: { erased: 'collectTenantErasure' },
  inboundClearanceKey: { erased: 'collectTenantErasure' },
  clearancesListKey: PART,
  inboundClearancesListKey: PART,
  clearanceGsi1: GSI,
  clearancesListGsi1pk: GSI,
  registrationReviewKey: { erased: 'collectTenantErasure' },
  registrationReviewsListKey: PART,
  registrationReviewGsi1: GSI,
  registrationReviewsListGsi1pk: GSI,
  veteransAffiliationKey: { erased: 'collectTenantErasure' },
  veteransAffiliationsListKey: PART,
  veteransRequestKey: { erased: 'collectTenantErasure' },
  outboundVeteransRequestKey: { erased: 'collectTenantErasure' },
  veteransRequestsListKey: PART,
  outboundVeteransRequestsListKey: PART,
  veteransRequestGsi1: GSI,
  veteransRequestsListGsi1pk: GSI,
  postponementKey: { erased: 'collectTenantErasure' },
  outboundPostponementKey: { erased: 'collectTenantErasure' },
  postponementsListKey: PART,
  outboundPostponementsListKey: PART,
  postponementGsi1: GSI,
  postponementsListGsi1pk: GSI,

  // ── Series, season runs, officials ──
  seriesKey: { erased: 'collectTenantErasure' },
  seriesGsi1: GSI,
  seriesListGsi1pk: GSI,
  seasonRunKey: { erased: 'collectTenantErasure' },
  seasonRunGsi1: GSI,
  seasonRunsListGsi1pk: GSI,
  umpireKey: { erased: 'listUmpireAndOfficialsKeys' },
  umpireGsi1: GSI,
  umpiresListGsi1pk: GSI,
  scorerKey: { erased: 'listUmpireAndOfficialsKeys' },
  scorerGsi1: GSI,
  scorersListGsi1pk: GSI,
  fixtureOfficialsKey: { erased: 'listUmpireAndOfficialsKeys' },
  fixtureOfficialsListKey: PART,
  officialsNotifyKey: { erased: 'listUmpireAndOfficialsKeys' },
  officialsNotifyListKey: PART,

  // ── Users and signups (#41) ──
  userKey: { erased: STEP },
  userTenantMarkerKey: { erased: 'collectTenantErasure' },
  userGsi1: GSI,
  usersListGsi1pk: GSI,
  operatorMarkerKey: { kept: 'operators are platform staff, not members of a union' },
  operatorGsi1: GSI,
  pendingSignupKey: { erased: 'listPendingSignupKeys' },
  pendingSignupsListKey: PART,
  signupSubKey: { erased: 'listPendingSignupKeys' },
  signupSubPk: PART,
  // Club / official signup tokens are revoked by revokeSignupLinks (named by CONFIG). A player
  // registration token is global and is not deleted: it names only the tenant slug and club id
  // and, since #43, opens nothing once its club is gone (resolveRegLink 404s). Pre-existing.
  tokenKey: {
    kept: 'player registration TOKEN# rows: ids only, 404 once the club is erased (signup tokens are revoked)',
  },
  certKey: { erased: 'collectCertificateArtifacts' },
  publicLabelKey: {
    kept: 'ADR 0024: retired labels stay as tombstones so an address is never reissued',
  },

  // ── Results, scorecards, results posts ──
  fixtureResultKey: { erased: 'listFixtureResultKeys' },
  fixtureResultsListKey: PART,
  resultConfirmationKey: { erased: 'listFixtureResultKeys' },
  resultConfirmationsListKey: PART,
  pendingCorrectionKey: { erased: 'listFixtureResultKeys' },
  correctionIntentKey: { erased: 'listFixtureResultKeys' },
  correctionOpenKey: { erased: 'listFixtureResultKeys' },
  correctionOpenListKey: PART,
  fixtureScorecardKey: { erased: 'listFixtureScorecardKeys' },
  fixtureScorecardsListKey: PART,
  resultPostsPartitionPk: PART,
  resultPostsWatchKey: { erased: 'listResultPostsKeys' },
  resultPostsWatchListKey: PART,
  resultPostsEditsKey: { erased: 'listResultPostsKeys' },

  // ── Scouting ──
  scoutFileKey: { erased: 'listScoutPartitionKeys' },
  scoutFilesListKey: PART,
  scoutShaKey: { erased: 'listScoutPartitionKeys' },
  scoutSettingsKey: { erased: 'collectTenantErasure' },
  scoutListKey: { erased: 'listScoutPartitionKeys' },
  scoutListCountKey: { erased: 'listScoutPartitionKeys' },
  scoutListsListKey: PART,

  // ── Medicoach sync partition `TENANT#<t>#SYNC` (incl. #46/#50/#53 ref v2 rows) ──
  syncPartitionPk: PART,
  syncCursorKey: { erased: 'listSyncPartitionKeys' },
  syncHealthKey: { erased: 'listSyncPartitionKeys' },
  syncLogKey: { erased: 'listSyncPartitionKeys' },
  syncLogsListKey: PART,
  syncConflictKey: { erased: 'listSyncPartitionKeys' },
  syncConflictsListKey: PART,
  pendingSyncKey: { erased: 'listSyncPartitionKeys' },
  pendingSyncListKey: PART,
  pendingPlayerSyncKey: { erased: 'listSyncPartitionKeys' },
  pendingPlayerSyncListKey: PART,
  pendingSquadSyncKey: { erased: 'listSyncPartitionKeys' },
  pendingSquadSyncListKey: PART,
  playerReviewKey: { erased: 'listSyncPartitionKeys' },
  playerReviewsListKey: PART,
  playerDistinctKey: { erased: 'listSyncPartitionKeys' },
  playerDistinctListKey: PART,
  playerSyncOptOutKey: { erased: 'listSyncPartitionKeys' },
  playerSyncOptOutListKey: PART,
  playerSyncRefV2AckKey: { erased: 'listSyncPartitionKeys' },
  playerSyncRefV2AckListKey: PART,
  playerSyncV2OnlyMarkKey: { erased: 'listSyncPartitionKeys' },
  playerSyncV2OnlyMarkListKey: PART,
  reportOpenKey: { erased: 'listSyncPartitionKeys' },
  reportOpenListKey: PART,
  squadOpenKey: { erased: 'listSyncPartitionKeys' },
  squadOpenListKey: PART,

  // ── Captain's reports, squads, document requests (#43 link rows) ──
  captainsReportPartitionPk: PART,
  captainsReportKey: { erased: 'listCaptainsReportPartitionKeys' },
  captainsReportsListKey: PART,
  captainsReportCounterKey: { erased: 'listCaptainsReportPartitionKeys' },
  captainsReportNotifyKey: { erased: 'listCaptainsReportPartitionKeys' },
  squadRequestKey: { erased: 'listCaptainsReportPartitionKeys' },
  squadRequestsListKey: PART,
  squadRequestNotifyKey: { erased: 'listCaptainsReportPartitionKeys' },
  teamCaptainKey: { erased: 'listCaptainsReportPartitionKeys' },
  teamCaptainsListKey: PART,
  teamLastCaptainKey: { erased: 'listCaptainsReportPartitionKeys' },
  teamLastCaptainsListKey: PART,
  docRequestPartitionPk: PART,
  docRequestKey: { erased: 'listDocRequestPartitionKeys' },
  docRequestLinkKey: { erased: 'listDocRequestPartitionKeys' },
  docRequestNotifyKey: { erased: 'listDocRequestPartitionKeys' },

  // ── Audit trail (#40 read entries share the month partitions) ──
  auditPartitionPk: PART,
  auditHeadlineKey: { erased: 'listAuditKeys' },
  auditDetailKey: { erased: 'listAuditKeys' },
  auditEntityPointerKey: { erased: 'listAuditKeys' },
  auditClubPointerKey: { erased: 'listAuditKeys' },
  auditActorPointerKey: { erased: 'listAuditKeys' },

  // ── WhatsApp ledgers ──
  whatsappMessageKey: { kept: 'global wamid lookup, ids only (no PII), self-expires (expiresAt)' },
  broadcastPartitionPk: PART,
  // A run id is chosen by the one-off script (a timestamp), so it cannot be derived: every
  // delivery write also writes a tenant-findable run pointer, and erasure walks the runs through
  // it. Rows written before the pointers existed self-expire (180 days); erase-tenant says so
  // (repo.broadcastResidueNote).
  broadcastDeliveryKey: { erased: 'listBroadcastErasureKeys' },
  broadcastRunsPk: PART,
  broadcastRunPointerKey: { erased: 'listBroadcastErasureKeys' },

  // ── Security rows (#40, #42, #43) ──
  canaryConfigKey: {
    kept: 'platform-wide: HMAC tags and decoy tenant slugs only, no natural key or person',
  },
  userRateKey: { kept: 'keyed by login, not tenant; counters only, TTL within hours' },
  // Per (tenant, login): a weekly counter and one marker per player read outside the caller's
  // clubs. Keyed on the login sub, so erasure cannot list them without a scan; every item has a
  // TTL of at most 8 days, and holds counts and a player's natural key (a hash), never a name.
  readBreadthKey: { kept: 'keyed by login sub (no scan-free listing); counts only, TTL <= 8 days' },
  readBreadthConfigKey: { kept: 'platform-wide meter settings, no tenant data' },
  linkLegacyConfigKey: { kept: 'platform-wide legacy-link cutoff, no tenant data' },
};

const repoSrc = readFileSync(new URL('../src/repo.ts', import.meta.url), 'utf8');
const keysSrc = readFileSync(new URL('../src/keys.ts', import.meta.url), 'utf8');

/** Top-level function bodies of repo.ts by name. */
const functions = new Map<string, string>();
for (const m of repoSrc.matchAll(/^(?:export )?(?:async )?function (\w+)[\s\S]*?^\}$/gm))
  functions.set(m[1], m[0]);

/** Call a builder with readable placeholders (`TNT` for the tenant) and return its pk. */
function pkOf(name: string): string | null {
  const v = (K as Record<string, unknown>)[name];
  if (typeof v !== 'function') return null;
  const sig = new RegExp(`export (?:const ${name} = \\(|function ${name}\\()([^)]*)\\)`).exec(
    keysSrc,
  );
  const params = (sig?.[1] ?? '')
    .split(',')
    .map((p) => p.trim().split(/[:?=]/)[0].trim())
    .filter(Boolean);
  const args = params.map((p) =>
    /tenant|slug/i.test(p)
      ? 'TNT'
      : p === 'at'
        ? '2026-12-01T00:00:00.000Z'
        : p === 'month'
          ? '2026-12'
          : `<${p}>`,
  );
  const out = (v as (...a: string[]) => unknown)(...args);
  if (typeof out === 'string') return out;
  const pk = (out as { pk?: unknown } | null)?.pk;
  return typeof pk === 'string' ? pk : null;
}

test('every key builder in keys.ts has an erasure decision', () => {
  const exported = Object.keys(K).sort();
  const missing = exported.filter((n) => !(n in DECISIONS));
  assert.deepEqual(
    missing,
    [],
    `new key types with no erasure decision (add them to DECISIONS): ${missing.join(', ')}`,
  );
  const stale = Object.keys(DECISIONS).filter((n) => !exported.includes(n));
  assert.deepEqual(stale, [], `decisions for builders that no longer exist: ${stale.join(', ')}`);
});

test('a tenant-scoped row key is erased or kept, never waved through as a helper', () => {
  const bad = Object.entries(DECISIONS)
    .filter(([, d]) => 'helper' in d)
    .filter(([name]) => {
      const v = (K as Record<string, unknown>)[name];
      if (typeof v !== 'function') return false;
      const sig = new RegExp(`export const ${name} = \\(([^)]*)\\)`).exec(keysSrc);
      const takesTenant = /tenant|slug/.test(sig?.[1] ?? '');
      const out = takesTenant ? pkOf(name) : null;
      // A helper may return a partition string or a { pk, skPrefix } list key; a full row key
      // ({ pk, sk }) is a row and needs a real decision.
      const row = (() => {
        try {
          const r = (v as (...a: string[]) => unknown)('TNT', 'a', 'b', 'c', 'd');
          return typeof r === 'object' && r !== null && 'sk' in r;
        } catch {
          return false;
        }
      })();
      return takesTenant && out !== null && row;
    })
    .map(([n]) => n);
  assert.deepEqual(bad, [], `row keys marked as helpers: ${bad.join(', ')}`);
});

test('each erased key is reached by a collector that tenant erasure runs', () => {
  const collect = functions.get('collectTenantErasure')!;
  assert.ok(collect, 'collectTenantErasure is still a top-level function');
  // Erasure steps outside the collector, each checked to exist.
  const otherSteps: Record<string, string | undefined> = {
    clearTenantErasing: functions.get('clearTenantErasing'),
    collectTenantErasure: collect,
  };
  const problems: string[] = [];
  for (const [name, d] of Object.entries(DECISIONS)) {
    if (!('erased' in d) || d.erased === STEP) continue;
    const collector = d.erased;
    const body = otherSteps[collector] ?? functions.get(collector);
    if (!body) {
      problems.push(`${name}: no function ${collector} in repo.ts`);
      continue;
    }
    if (!(collector in otherSteps) && !new RegExp(`\\b${collector}\\(`).test(collect)) {
      problems.push(`${name}: ${collector} is not called by collectTenantErasure`);
      continue;
    }
    // The collector builds this key, or a builder of the same partition (its list key or the
    // whole-partition pk). One level of helper calls is followed (e.g. listPlayers).
    const want = pkOf(name);
    const callees = [...body.matchAll(/\b(\w+)\(/g)]
      .map((m) => functions.get(m[1]))
      .filter((b): b is string => !!b);
    const reaches = [body, ...callees].some((b) =>
      Object.keys(K).some((builder) => {
        if (!new RegExp(`\\b${builder}\\(`).test(b)) return false;
        if (builder === name) return true;
        // A builder on the shared root partition must match by name stem (venues vs exports).
        if (want === 'TENANT#TNT')
          return builder.replace(/s?ListKey$|Key$/, '') === name.replace(/Key$/, '');
        return want !== null && pkOf(builder) === want;
      }),
    );
    if (!reaches) problems.push(`${name}: ${collector} never builds its partition (${want})`);
  }
  assert.deepEqual(problems, []);
});
