/**
 * DynamoDB key builders — the single source of truth for the tenant-scoped
 * single-table layout. Every tenant-owned item is partitioned under
 * `TENANT#<t>#…`; this prefix IS the tenant-isolation boundary, so all reads and
 * writes must go through these helpers and never hand-build a key.
 *
 * See docs/architecture/data-model.md for the full access-pattern → key mapping.
 */
import { createHash } from 'node:crypto';
import { PLATFORM_TENANT } from './types.js';

export type EntityType =
  | 'CLUB'
  | 'SERIES'
  | 'SEASONRUN'
  | 'VENUE'
  | 'USER'
  | 'CLEARANCE'
  | 'REGREVIEW'
  | 'VETAFFIL'
  | 'VETREQ'
  | 'POSTPONE'
  | 'UMPIRE'
  | 'SCORER';

const tenantPrefix = (tenant: string) => `TENANT#${tenant}`;

/**
 * The erasure fence (repo.markTenantErasing), in its OWN partition: no config save, cohort
 * clear or tenant-partition query ever touches it, so a whole-row config Put from a stale read
 * cannot wipe it while an erasure is running.
 */
export const tenantErasingKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#ERASING`,
  sk: 'FENCE',
});

/** Tenant config item (branding, deadline, knownClubs, requiredDocs override). */
export const tenantConfigKey = (tenant: string) => ({
  pk: tenantPrefix(tenant),
  sk: 'CONFIG',
});

/**
 * gsi1 attributes that make a tenant CONFIG row enumerable platform-wide (the
 * operator portal's registry listing). Derived INSIDE createTenantConfig /
 * putTenantConfig from `config.tenant` — never supplied by callers — because
 * stripKeys removes gsi attrs on read and putTenantConfig whole-item-Puts, so a
 * read-modify-write would otherwise silently delist the tenant.
 */
export const tenantConfigGsi1 = (slug: string) => ({
  gsi1pk: 'PLATFORM#TENANTS',
  gsi1sk: slug,
});

/**
 * The canary config row (security plan Task 0.2): the platform-wide set of canary natural keys.
 * Outside every tenant partition, so no tenant query, listing or erasure ever reaches it.
 */
export const canaryConfigKey = () => ({ pk: 'PLATFORM#CANARY', sk: 'CONFIG' });

/**
 * Per-user request counters (security plan Task 2.2): one item per (signed-in person, bucket),
 * e.g. `W#<minute>` for the request limiter or `CLEARANCE#<day>` for the clearance cap. Keyed on
 * the Cognito `sub`, outside every tenant partition (a person may belong to several unions).
 * Every item carries `expiresAt`, so TTL clears it within hours of its window closing.
 */
export const userRateKey = (sub: string, bucket: string) => ({
  pk: `RATE#USER#${sub}`,
  sk: bucket,
});

/**
 * The read-breadth meter (security plan Task 2.2): per (tenant, signed-in person), a counter item
 * per week (`C#w<week>`, attributes per hour, day and week) and one marker item per player read
 * OUTSIDE the caller's clubs, per window (`M#<window><bucket>#<naturalKey>`). TTL-bound like
 * {@link userRateKey}; no tenant erasure needs to reach them.
 */
export const readBreadthKey = (tenant: string, sub: string, sk: string) => ({
  pk: `BREADTH#${tenant}#${sub}`,
  sk,
});

/** The read-breadth meter's config row: mode (shadow | enforce) and thresholds. Platform-wide. */
export const readBreadthConfigKey = () => ({ pk: 'PLATFORM#SECURITY', sk: 'READ_BREADTH' });

/** The stored legacy-link cutoff row (link-legacy.ts): per link kind, when legacy links stop. */
export const linkLegacyConfigKey = () => ({ pk: 'PLATFORM#SECURITY', sk: 'LINK_LEGACY' });

/** gsi1pk used to enumerate every tenant CONFIG row (platform registry). */
export const tenantsListGsi1pk = () => 'PLATFORM#TENANTS';

/**
 * A tenant's public-address record (ADR 0024): `{ publicSlug, history, updatedAt }`, the label
 * its web address uses. Deliberately NOT a field on CONFIG — putTenantConfig is a whole-item
 * Put used read-spread-write everywhere, so a stale save would wipe it and revive a retired
 * address. Absent = the tenant is on its own slug.
 */
export const tenantPublicAddressKey = (tenant: string) => ({
  pk: tenantPrefix(tenant),
  sk: 'PUBLICADDR',
});

/**
 * One record per public label ever claimed or retired: `{ tenant, status, claimedAt,
 * retiredAt? }`. Its own partition, so label → tenant is a single GetItem. Retired records
 * are permanent tombstones (never deleted, never reissued to another tenant).
 */
export const publicLabelKey = (label: string) => ({
  pk: `PUBLICADDR#${label}`,
  sk: 'PUBLICADDR',
});

/**
 * Player-register export audit item. Co-located with the tenant CONFIG row
 * (pk `TENANT#<t>`, distinct EXPORT# sk) so it is tenant-isolated and queryable by
 * `begins_with(sk,'EXPORT#')` without a gsi1 entry. It carries no player PII (just
 * actor + counts), but sits ABOVE the `tenantErasurePrefix` sweep (which only matches
 * `TENANT#<t>#…`), so tenant erasure must enumerate it explicitly (see listExportLogKeys).
 */
export const exportLogKey = (tenant: string, iso: string, id: string) => ({
  pk: tenantPrefix(tenant),
  sk: `EXPORT#${iso}#${id}`,
});

/** pk + sk-prefix to query a tenant's export history (and to enumerate for erasure). */
export const exportLogsListKey = (tenant: string) => ({
  pk: tenantPrefix(tenant),
  skPrefix: 'EXPORT#',
});

/**
 * Player-erasure audit item (admin `DELETE /admin/players/:nk`). Same layout and rationale as
 * the EXPORT# items: pk `TENANT#<t>`, a fresh `PLAYERERASE#<iso>#<id>` sk per erasure. It
 * carries NO player PII (actor + per-category counts only — never the name, natural key or
 * contact), and sits ABOVE the `tenantErasurePrefix` sweep, so tenant erasure enumerates it
 * explicitly (see listPlayerEraseLogKeys).
 */
export const playerEraseLogKey = (tenant: string, iso: string, id: string) => ({
  pk: tenantPrefix(tenant),
  sk: `PLAYERERASE#${iso}#${id}`,
});

/**
 * Official-erasure audit item (admin `DELETE /umpires/:id`, `/scorers/:id`). Same layout as
 * PLAYERERASE#: pk `TENANT#<t>`, a fresh `OFFICIALERASE#<iso>#<id>` sk per erase run. PII-free
 * (role, registry id, actor, counts); above the prefix sweep, so tenant erasure enumerates it.
 */
export const officialEraseLogKey = (tenant: string, iso: string, id: string) => ({
  pk: tenantPrefix(tenant),
  sk: `OFFICIALERASE#${iso}#${id}`,
});

/** pk + sk-prefix to query a tenant's official-erasure audit rows. */
export const officialEraseLogsListKey = (tenant: string) => ({
  pk: tenantPrefix(tenant),
  skPrefix: 'OFFICIALERASE#',
});

/** pk + sk-prefix to query a tenant's player-erasure audit rows (and to enumerate for erasure). */
export const playerEraseLogsListKey = (tenant: string) => ({
  pk: tenantPrefix(tenant),
  skPrefix: 'PLAYERERASE#',
});

/** A single club. */
export const clubKey = (tenant: string, clubId: string) => ({
  pk: `${tenantPrefix(tenant)}#CLUB#${clubId}`,
  sk: 'META',
});

/**
 * Idempotency marker for an admin "send invite" click. Lives in the club's item
 * collection (same pk as the club META, distinct sk) so it's tenant-isolated, but it
 * has no gsi1 entry, so it never surfaces in getClub/listClubs (sk='META' / gsi1).
 * Because the marker stores recipient contact in its results, tenant/cohort erasure
 * must enumerate it explicitly via `listClubInviteKeys` (a `begins_with(sk,'INVITE#')`
 * query) — the gsi1-based erase set would otherwise miss it. The `attribute_not_exists`
 * claim on this key is the server-side double-send guard.
 */
export const clubInviteKey = (tenant: string, clubId: string, idempotencyKey: string) => ({
  pk: `${tenantPrefix(tenant)}#CLUB#${clubId}`,
  sk: `INVITE#${idempotencyKey}`,
});

/** gsi1 attributes that make a club listable within its tenant. */
export const clubGsi1 = (tenant: string, name: string) => ({
  gsi1pk: `${tenantPrefix(tenant)}#TYPE#CLUB`,
  gsi1sk: name,
});

/** gsi1pk used to query every club in a tenant. */
export const clubsListGsi1pk = (tenant: string) => `${tenantPrefix(tenant)}#TYPE#CLUB`;

/** A single series (fixtures embedded). */
export const seriesKey = (tenant: string, seriesId: string) => ({
  pk: `${tenantPrefix(tenant)}#SERIES#${seriesId}`,
  sk: 'META',
});

export const seriesGsi1 = (tenant: string, startDate: string) => ({
  gsi1pk: `${tenantPrefix(tenant)}#TYPE#SERIES`,
  gsi1sk: startDate ?? '',
});

export const seriesListGsi1pk = (tenant: string) => `${tenantPrefix(tenant)}#TYPE#SERIES`;

/**
 * A season run — one competition being played out across its stages (ADR 0008).
 * Mirrors the SERIES layout exactly: own partition, `META` sk, gsi1 for the tenant
 * listing. It holds no fixtures (those live on the Series each stage-group materialises
 * into), so it stays small however long the season runs.
 */
export const seasonRunKey = (tenant: string, runId: string) => ({
  pk: `${tenantPrefix(tenant)}#SEASONRUN#${runId}`,
  sk: 'META',
});

/** Sorted by season label so the listing reads newest-season-last, like series by date. */
export const seasonRunGsi1 = (tenant: string, seasonLabel: string) => ({
  gsi1pk: `${tenantPrefix(tenant)}#TYPE#SEASONRUN`,
  gsi1sk: seasonLabel ?? '',
});

export const seasonRunsListGsi1pk = (tenant: string) => `${tenantPrefix(tenant)}#TYPE#SEASONRUN`;

/**
 * A venue in the tenant's master ground list (ADR 0008 phase 2).
 *
 * Co-located with the tenant CONFIG row (pk `TENANT#<t>`, distinct `VENUE#` sk) rather
 * than living inside TenantConfig: a region has hundreds of grounds and their
 * availability windows change constantly, so they are operational data, not setup data
 * — and an array that size on the CONFIG item would push at the 400KB ceiling and widen
 * every read-modify-write of unrelated settings.
 *
 * Like the EXPORT# items, this sits ABOVE the `TENANT#<t>#…` erasure prefix, so tenant
 * erasure must enumerate it explicitly (see listVenues).
 */
export const venueKey = (tenant: string, venueId: string) => ({
  pk: tenantPrefix(tenant),
  sk: `VENUE#${venueId}`,
});

/** pk + sk-prefix to query a tenant's venues (and to enumerate them for erasure). */
export const venuesListKey = (tenant: string) => ({
  pk: tenantPrefix(tenant),
  skPrefix: 'VENUE#',
});

/**
 * An umpire in the tenant's registry. Own partition + `META`, listed through gsi1 like
 * clubs. Holds contact details (phone/email), so tenant erasure enumerates it explicitly.
 */
export const umpireKey = (tenant: string, umpireId: string) => ({
  pk: `${tenantPrefix(tenant)}#UMPIRE#${umpireId}`,
  sk: 'META',
});

export const umpireGsi1 = (tenant: string, displayName: string) => ({
  gsi1pk: `${tenantPrefix(tenant)}#TYPE#UMPIRE`,
  gsi1sk: displayName || ' ',
});

export const umpiresListGsi1pk = (tenant: string) => `${tenantPrefix(tenant)}#TYPE#UMPIRE`;

/**
 * A scorer in the tenant's register — the same shape and listing as umpires (own partition +
 * `META`, gsi1 by name). Holds contact details, so erasure enumerates it explicitly.
 */
export const scorerKey = (tenant: string, scorerId: string) => ({
  pk: `${tenantPrefix(tenant)}#SCORER#${scorerId}`,
  sk: 'META',
});

export const scorerGsi1 = (tenant: string, displayName: string) => ({
  gsi1pk: `${tenantPrefix(tenant)}#TYPE#SCORER`,
  gsi1sk: displayName || ' ',
});

export const scorersListGsi1pk = (tenant: string) => `${tenantPrefix(tenant)}#TYPE#SCORER`;

/**
 * The officials appointed to ONE fixture. Deliberately NOT inside the Series item: an
 * officials write must never contend with (or be lost to) a whole-series PATCH, reset
 * approval or run a clash gate. Every fixture's item shares one tenant partition so
 * `GET /series` joins them all with a single Query (a few hundred small rows per season).
 */
export const fixtureOfficialsKey = (tenant: string, seriesId: string, fixtureId: string) => ({
  pk: `${tenantPrefix(tenant)}#OFFICIALS`,
  sk: `FIXOFFICIALS#${seriesId}#${fixtureId}`,
});

/** pk + sk-prefix to query every fixture's officials in a tenant. */
export const fixtureOfficialsListKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#OFFICIALS`,
  skPrefix: 'FIXOFFICIALS#',
});

/**
 * The appointment-notice ledger: one row per (fixture, role, official), in the officials
 * partition under a `NOTIFY#officials#` prefix (every FIXOFFICIALS read uses
 * `begins_with(sk,'FIXOFFICIALS#')`, so these never surface as appointments). The two
 * appointment routes enqueue rows; the OfficialNotices cron drains them.
 */
export const officialsNotifyKey = (
  tenant: string,
  seriesId: string,
  fixtureId: string,
  role: string,
  umpireId: string,
) => ({
  pk: `${tenantPrefix(tenant)}#OFFICIALS`,
  sk: `NOTIFY#officials#${seriesId}#${fixtureId}#${role}#${umpireId}`,
});

/** pk + sk-prefix to query a tenant's officials-notice ledger (optionally one series'). */
export const officialsNotifyListKey = (tenant: string, seriesId?: string) => ({
  pk: `${tenantPrefix(tenant)}#OFFICIALS`,
  skPrefix: seriesId ? `NOTIFY#officials#${seriesId}#` : 'NOTIFY#officials#',
});

/** A player registration, partitioned under its club; naturalKey gives dedup. */
export const playerKey = (tenant: string, clubId: string, naturalKey: string) => ({
  pk: `${tenantPrefix(tenant)}#CLUB#${clubId}`,
  sk: `PLAYER#${naturalKey}`,
});

/** pk + sk-prefix to query all registrations for a club. */
export const playersListKey = (tenant: string, clubId: string) => ({
  pk: `${tenantPrefix(tenant)}#CLUB#${clubId}`,
  skPrefix: 'PLAYER#',
});

/**
 * A veterans second-club affiliation, partitioned under the VETERANS club (so that club's
 * portal can list its affiliates with a single own-partition Query). The pointing player row
 * lives in the player's PRIMARY club and carries `veteransClubId`; this record is a
 * denormalised index off it, written ONLY while that row is `active` (the write-on-activation
 * invariant — see docs/architecture/data-model.md). `naturalKey` is the player's identity HASH
 * (a sha256 of their ID/passport identity — see player-identity.ts:playerNaturalKey — NOT the
 * raw ID number), so it is still PII-adjacent: the affiliates GET projects it out (the veterans
 * club is not the player's own club). It has no gsi1/META listing, so tenant/cohort/club erasure
 * must enumerate `VETAFFIL#` items explicitly (see listVeteransAffiliations).
 */
export const veteransAffiliationKey = (tenant: string, vetsClubId: string, naturalKey: string) => ({
  pk: `${tenantPrefix(tenant)}#CLUB#${vetsClubId}`,
  sk: `VETAFFIL#${naturalKey}`,
});

/** pk + sk-prefix to query a veterans club's affiliates (and to enumerate them for erasure). */
export const veteransAffiliationsListKey = (tenant: string, vetsClubId: string) => ({
  pk: `${tenantPrefix(tenant)}#CLUB#${vetsClubId}`,
  skPrefix: 'VETAFFIL#',
});

/**
 * A veterans SQUAD-SELECTION request (ADR 0013). Stored as two items, mirroring the clearance
 * layout:
 *  - CANONICAL, under the player's PRIMARY club (the POPIA responsible party that confirms):
 *    carries the gsi1 entry (admin-wide listing) AND the `playerNaturalKey` (so accept can read
 *    the primary player row). The primary club is the one that must action the request.
 *  - MIRROR, under the VETERANS club that made the request (`OUTBOUND_VETREQ#`): NO gsi1 (so the
 *    admin lists each request once) and NO `playerNaturalKey` (the requesting club must never
 *    see the player's identity key — the finder only ever handed it an opaque HMAC handle).
 * Both partitions are a club's OWN partition, so a rep only ever queries their own pk.
 * Neither row has a META listing, so tenant/cohort/club erasure enumerates both prefixes.
 */
export const veteransRequestKey = (tenant: string, primaryClubId: string, id: string) => ({
  pk: `${tenantPrefix(tenant)}#CLUB#${primaryClubId}`,
  sk: `VETREQ#${id}`,
});

export const outboundVeteransRequestKey = (tenant: string, vetsClubId: string, id: string) => ({
  pk: `${tenantPrefix(tenant)}#CLUB#${vetsClubId}`,
  sk: `OUTBOUND_VETREQ#${id}`,
});

/** pk + sk-prefix to query the requests a club must action (it is the primary club). */
export const veteransRequestsListKey = (tenant: string, primaryClubId: string) => ({
  pk: `${tenantPrefix(tenant)}#CLUB#${primaryClubId}`,
  skPrefix: 'VETREQ#',
});

/** pk + sk-prefix to query the requests a club has made (it is the veterans club). */
export const outboundVeteransRequestsListKey = (tenant: string, vetsClubId: string) => ({
  pk: `${tenantPrefix(tenant)}#CLUB#${vetsClubId}`,
  skPrefix: 'OUTBOUND_VETREQ#',
});

/** gsi1 attributes that make the canonical veterans request listable tenant-wide (admin). */
export const veteransRequestGsi1 = (tenant: string, requestedAt: string) => ({
  gsi1pk: `${tenantPrefix(tenant)}#TYPE#VETREQ`,
  gsi1sk: requestedAt,
});

/** gsi1pk used to query every veterans request in a tenant (admin console). */
export const veteransRequestsListGsi1pk = (tenant: string) => `${tenantPrefix(tenant)}#TYPE#VETREQ`;

/**
 * A fixture POSTPONEMENT request (ADR 0015). Stored as two items, mirroring the veterans-request
 * layout:
 *  - CANONICAL, under the OPPOSING club (the one asked to agree): carries the gsi1 entry
 *    (admin-wide listing).
 *  - MIRROR, under the REQUESTING club (`OUTBOUND_POSTPONE#`): NO gsi1, so the admin lists each
 *    request once.
 * Every transition rewrites BOTH rows in one transaction conditioned on the canonical, so the
 * requesting club's view never goes stale. Neither row has a META listing, so tenant/cohort/club
 * erasure enumerates both prefixes.
 */
export const postponementKey = (tenant: string, opposingClubId: string, id: string) => ({
  pk: `${tenantPrefix(tenant)}#CLUB#${opposingClubId}`,
  sk: `POSTPONE#${id}`,
});

export const outboundPostponementKey = (tenant: string, requestingClubId: string, id: string) => ({
  pk: `${tenantPrefix(tenant)}#CLUB#${requestingClubId}`,
  sk: `OUTBOUND_POSTPONE#${id}`,
});

/** pk + sk-prefix to query the postponement requests a club was asked to agree (it is opposing). */
export const postponementsListKey = (tenant: string, opposingClubId: string) => ({
  pk: `${tenantPrefix(tenant)}#CLUB#${opposingClubId}`,
  skPrefix: 'POSTPONE#',
});

/** pk + sk-prefix to query the postponement requests a club opened (it is requesting). */
export const outboundPostponementsListKey = (tenant: string, requestingClubId: string) => ({
  pk: `${tenantPrefix(tenant)}#CLUB#${requestingClubId}`,
  skPrefix: 'OUTBOUND_POSTPONE#',
});

/** gsi1 attributes that make the canonical postponement request listable tenant-wide (admin). */
export const postponementGsi1 = (tenant: string, requestedAt: string) => ({
  gsi1pk: `${tenantPrefix(tenant)}#TYPE#POSTPONE`,
  gsi1sk: requestedAt,
});

/** gsi1pk used to query every postponement request in a tenant (admin console). */
export const postponementsListGsi1pk = (tenant: string) => `${tenantPrefix(tenant)}#TYPE#POSTPONE`;

/**
 * Player clearance (inter-club transfer). Stored as two items:
 *  - canonical, under the SOURCE club, carries the gsi1 entry (admin-wide listing);
 *  - mirror, under the DESTINATION club, has NO gsi1 (so admin lists each once).
 * Keeping the clearance in each club's own partition means a rep only ever queries
 * their own pk — no tenant-wide scan/filter, no cross-club read.
 */
export const clearanceKey = (tenant: string, fromClubId: string, clearanceId: string) => ({
  pk: `${tenantPrefix(tenant)}#CLUB#${fromClubId}`,
  sk: `CLEARANCE#${clearanceId}`,
});

export const inboundClearanceKey = (tenant: string, toClubId: string, clearanceId: string) => ({
  pk: `${tenantPrefix(tenant)}#CLUB#${toClubId}`,
  sk: `INBOUND_CLEARANCE#${clearanceId}`,
});

/** pk + sk-prefix to query the clearances a club must action (it is the source). */
export const clearancesListKey = (tenant: string, fromClubId: string) => ({
  pk: `${tenantPrefix(tenant)}#CLUB#${fromClubId}`,
  skPrefix: 'CLEARANCE#',
});

/** pk + sk-prefix to query the inbound clearances for a club (it is the destination). */
export const inboundClearancesListKey = (tenant: string, toClubId: string) => ({
  pk: `${tenantPrefix(tenant)}#CLUB#${toClubId}`,
  skPrefix: 'INBOUND_CLEARANCE#',
});

/** gsi1 attributes that make the canonical clearance listable tenant-wide (admin). */
export const clearanceGsi1 = (tenant: string, requestedAt: string) => ({
  gsi1pk: `${tenantPrefix(tenant)}#TYPE#CLEARANCE`,
  gsi1sk: requestedAt ?? '',
});

/** gsi1pk used to query every clearance in a tenant (admin console). */
export const clearancesListGsi1pk = (tenant: string) => `${tenantPrefix(tenant)}#TYPE#CLEARANCE`;

/**
 * A registration review (off-system alert or cross-club hold). ONE canonical item
 * under the DESTINATION club (the club that must action a hold), carrying the gsi1
 * entry so admins list every review cohort-wide in one query — same own-partition
 * read model as clearances, but without a mirror (a review has a single owner).
 * Like clearances/invites it has no META/gsi1-CLUB listing, so tenant/club erasure
 * must enumerate `REGREVIEW#` items explicitly (see listReviewsForClub).
 */
export const registrationReviewKey = (tenant: string, destClubId: string, id: string) => ({
  pk: `${tenantPrefix(tenant)}#CLUB#${destClubId}`,
  sk: `REGREVIEW#${id}`,
});

/** pk + sk-prefix to query a club's own registration reviews (it is the destination). */
export const registrationReviewsListKey = (tenant: string, destClubId: string) => ({
  pk: `${tenantPrefix(tenant)}#CLUB#${destClubId}`,
  skPrefix: 'REGREVIEW#',
});

/** gsi1 attributes that make a registration review listable tenant-wide (admin). */
export const registrationReviewGsi1 = (tenant: string, createdAt: string) => ({
  gsi1pk: `${tenantPrefix(tenant)}#TYPE#REGREVIEW`,
  gsi1sk: createdAt ?? '',
});

/** gsi1pk used to query every registration review in a tenant (admin console). */
export const registrationReviewsListGsi1pk = (tenant: string) =>
  `${tenantPrefix(tenant)}#TYPE#REGREVIEW`;

/**
 * Registration-link token. GLOBAL (not tenant-prefixed) and self-describing:
 * the item carries { tenant, clubId } so the public /register route resolves the
 * tenant from the token, never from the request host.
 */
export const tokenKey = (token: string) => ({
  pk: `TOKEN#${token}`,
  sk: 'META',
});

/**
 * A pending club self-signup (security plan Task 1.2), one row per proposed club id, in its
 * own tenant partition so the admin queue is one Query. Erasure enumerates it explicitly.
 */
export const pendingSignupKey = (tenant: string, clubId: string) => ({
  pk: `${tenantPrefix(tenant)}#SIGNUP`,
  sk: `CLUB#${clubId}`,
});

/** Query keys for every pending-signup row in a tenant. */
export const pendingSignupsListKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#SIGNUP`,
  skPrefix: 'CLUB#',
});

/**
 * GLOBAL per-login pointer to an undecided club signup: `{ tenant, clubId }`, no contact
 * details. The PreTokenGen trigger reads it (one Query by the signing-in sub) to stamp that
 * the rep proved their email, and the cleanup paths read it to know whether a login without a
 * USER# record still has another signup waiting before they delete the Cognito account.
 */
export const signupSubKey = (sub: string, tenant: string, clubId: string) => ({
  pk: `SIGNUPSUB#${sub}`,
  sk: `${tenant}#${clubId}`,
});

/** The pk holding every signup pointer for one login. */
export const signupSubPk = (sub: string) => `SIGNUPSUB#${sub}`;

/**
 * Clearance-certificate registry item. GLOBAL (not tenant-prefixed) like TOKEN#: the public
 * verify route resolves the tenant FROM the item, never from the request host. Not
 * tenant-enumerable, so erasure harvests serials from clearance rows' certificateMeta.
 */
export const certKey = (serial: string) => ({
  pk: `CERT#${serial}`,
  sk: 'META',
});

/** A user profile (memberships live here — source of truth for PreTokenGen). */
export const userKey = (sub: string) => ({
  pk: `USER#${sub}`,
  sk: 'META',
});

/**
 * Per-membership marker item: one per (user, tenant) so a user with multiple
 * memberships is enumerable under EVERY tenant they belong to (a single GSI on
 * the META item could only index one tenant). Listed via gsi1 for offboarding.
 */
export const userTenantMarkerKey = (sub: string, tenant: string) => ({
  pk: `USER#${sub}`,
  sk: `TENANT#${tenant}`,
});

/** gsi1 attributes that make a user-tenant marker listable within a tenant. */
export const userGsi1 = (tenant: string, email: string) => ({
  gsi1pk: `${tenantPrefix(tenant)}#TYPE#USER`,
  gsi1sk: email,
});

export const usersListGsi1pk = (tenant: string) => `${tenantPrefix(tenant)}#TYPE#USER`;

/**
 * Marker making PLATFORM OPERATORS enumerable — deliberately in its own namespace, NOT
 * the per-tenant roster one above.
 *
 * The `'*'` membership is skipped by the tenant-roster markers on purpose: `'*'` is not a
 * tenant, and an operator must never surface in a tenant's user list. That invariant is
 * preserved here — this marker's gsi1pk is `PLATFORM#OPERATORS`, which no tenant query can
 * ever match. It exists because tenant creation needs to enumerate operators, and the only
 * alternative was a full table scan on every create.
 */
export const operatorMarkerKey = (sub: string) => ({
  pk: `USER#${sub}`,
  sk: 'PLATFORM#OPERATOR',
});

export const operatorGsi1 = (email: string) => ({
  gsi1pk: OPERATORS_GSI1PK,
  gsi1sk: email,
});

export const OPERATORS_GSI1PK = 'PLATFORM#OPERATORS';

/**
 * A medicoach-owned fixture RESULT (ADR 0016), one item per fixture. Deliberately NOT inside
 * the series item: results arrive from the sync puller at any moment, and a whole-series
 * admin PATCH (or an importer's putSeries) would otherwise overwrite them or lose them to a
 * version conflict. All of a tenant's results share one partition so GET /series joins them
 * with a single Query. The item may hold a captain's player ref (a hashed ID number), so it
 * is personal data: never served raw, and erased explicitly (eraseTenantData/clearCohort).
 */
export const fixtureResultKey = (tenant: string, seriesId: string, fixtureId: string) => ({
  pk: `${tenantPrefix(tenant)}#FIXRESULT`,
  sk: `FIXRESULT#${seriesId}#${fixtureId}`,
});

/** pk + sk-prefix to query every result in a tenant. */
export const fixtureResultsListKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#FIXRESULT`,
  skPrefix: 'FIXRESULT#',
});

/**
 * The union office's confirmation of ONE fixture's result ("checked and validated"). Its own
 * item beside the result, never on it: the sync puller replaces the FIXRESULT# item whole on
 * every newer result, which would wipe a field stored there. The confirmation names the
 * `recordedAt` it checked, so a newer or cleared result simply stops matching it.
 */
export const resultConfirmationKey = (tenant: string, seriesId: string, fixtureId: string) => ({
  pk: `${tenantPrefix(tenant)}#FIXRESULT`,
  sk: `RESULTCONF#${seriesId}#${fixtureId}`,
});

/**
 * A pending "confirm for the admin" of a result correction (contract §9): kept beside the
 * result and its confirmation, in the same partition, so tenant erasure takes it with them.
 */
export const pendingCorrectionKey = (tenant: string, seriesId: string, fixtureId: string) => ({
  pk: `${tenantPrefix(tenant)}#FIXRESULT`,
  sk: `RESULTCORR#${seriesId}#${fixtureId}`,
});

/**
 * A correction's intent snapshot (contract §9): the result smart club held BEFORE asking
 * medicoach, one item per idempotency key, written before the call so a retry with the same
 * key audits against the original "before". Same partition (tenant erasure takes it); the
 * `RESULTCORRINTENT#` prefix never matches a `RESULTCORR#<series>#` query.
 */
export const correctionIntentKey = (
  tenant: string,
  seriesId: string,
  fixtureId: string,
  idempotencyKey: string,
) => ({
  pk: `${tenantPrefix(tenant)}#FIXRESULT`,
  sk: `RESULTCORRINTENT#${seriesId}#${fixtureId}#${idempotencyKey}`,
});

/**
 * The open index of correction intents whose outcome smart club has not learned yet (contract
 * §9 reconcile): one row per intent snapshot, written with it and deleted once the correction
 * is claimed (audited) or definitively refused. Sorted by the snapshot's instant first, so the
 * sync's sweep reads only the intents older than its cutoff with ONE Query. Same partition as
 * the results (tenant erasure, cohort clear and a series delete take it); the
 * `RESULTCORROPEN#` prefix never matches a `RESULTCORR#` query.
 */
export const correctionOpenKey = (
  tenant: string,
  at: string,
  seriesId: string,
  fixtureId: string,
  idempotencyKey: string,
) => ({
  pk: `${tenantPrefix(tenant)}#FIXRESULT`,
  sk: `RESULTCORROPEN#${at}#${seriesId}#${fixtureId}#${idempotencyKey}`,
});

/** pk + sk-prefix of a tenant's open correction intents. */
export const correctionOpenListKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#FIXRESULT`,
  skPrefix: 'RESULTCORROPEN#',
});

export const resultConfirmationsListKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#FIXRESULT`,
  skPrefix: 'RESULTCONF#',
});

/**
 * A medicoach SCORECARD for one fixture (FIXSCORECARD#), next to its FIXRESULT#. Its own
 * partition so the sweep lists a tenant's scorecards with one Query. Holds player names
 * (personal data): erased explicitly with the tenant / cohort / series.
 */
export const fixtureScorecardKey = (tenant: string, seriesId: string, fixtureId: string) => ({
  pk: `${tenantPrefix(tenant)}#FIXSCORECARD`,
  sk: `FIXSCORECARD#${seriesId}#${fixtureId}`,
});

/** pk + sk-prefix to query every scorecard in a tenant. */
export const fixtureScorecardsListKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#FIXSCORECARD`,
  skPrefix: 'FIXSCORECARD#',
});

/**
 * One operator-uploaded scouting CSV (ADR 0025): the manifest row for a raw file kept in the
 * Uploads bucket under `<slug>/scouting/<kind>/<fileId>.csv`. Its own partition so the
 * Scouting area lists a client's files with one Query and erasure drops it whole.
 */
export const scoutFileKey = (tenant: string, kind: string, fileId: string) => ({
  pk: `${tenantPrefix(tenant)}#SCOUTFILE`,
  sk: `SCOUTFILE#${kind}#${fileId}`,
});

/** pk + sk-prefix to query every scouting file in a tenant. */
export const scoutFilesListKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#SCOUTFILE`,
  skPrefix: 'SCOUTFILE#',
});

/**
 * The content index of a client's scouting files: one item per sha256 in the manifest partition
 * (`{ fileId, name }`), written in the same transaction as the manifest row with
 * `attribute_not_exists(pk)` — so a duplicate upload is one conditional write, not a manifest
 * read, and two concurrent commits of the same bytes cannot both land. Its sk prefix is not
 * `SCOUTFILE#`, so listing the manifest never reads it.
 */
export const scoutShaKey = (tenant: string, sha256: string) => ({
  pk: `${tenantPrefix(tenant)}#SCOUTFILE`,
  sk: `SCOUTSHA#${sha256}`,
});

/** The client's Scouting settings (focus, union names, tier keywords). One item. */
export const scoutSettingsKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#SCOUTCFG`,
  sk: 'SCOUTCFG',
});

/**
 * One entry of a client's shared Scouting list (watchlist / shortlist / tracking, ADR 0025).
 * The key is free text the browser builds (a player or club name plus a qualifier), so the sk
 * carries its SHA-1 (hex: fixed length, no separator characters) and the raw key is stored as
 * an attribute. Its own partition: one Query lists every list, erasure drops it whole.
 */
export const scoutListKey = (tenant: string, list: string, key: string) => ({
  pk: `${tenantPrefix(tenant)}#SCOUTLIST`,
  sk: `LIST#${list}#${createHash('sha1').update(key).digest('hex')}`,
});

/**
 * How many entries one shared list holds (`{ n }`), kept by the same transaction that adds or
 * removes an entry, so the cap is one conditional update rather than a COUNT query. Its sk
 * prefix is not `LIST#`, so listing the entries never reads it.
 */
export const scoutListCountKey = (tenant: string, list: string) => ({
  pk: `${tenantPrefix(tenant)}#SCOUTLIST`,
  sk: `COUNT#${list}`,
});

/** pk + sk-prefix to query every shared-list entry in a tenant (add `<list>#` for one list). */
export const scoutListsListKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#SCOUTLIST`,
  skPrefix: 'LIST#',
});

/**
 * Results-posts download watch (docs/api/result-posts.md, change tracking): one item per tenant
 * and weekend, keyed by the weekend's first day. Holds the download fingerprint (scores and
 * hashes, never player names), who downloaded (user ids, the latest downloader's email and
 * name) and the pending change summary (name-free lines). Its own partition so the change check
 * lists a tenant's recent weekends with one Query; erased with the tenant and the cohort, and
 * deleted by DynamoDB's TTL 30 days after the weekend stops being watched.
 */
export const resultPostsPartitionPk = (tenant: string) => `${tenantPrefix(tenant)}#RESULTPOSTS`;

export const resultPostsWatchKey = (tenant: string, from: string) => ({
  pk: resultPostsPartitionPk(tenant),
  sk: `RESULTPOSTS#${from}`,
});

/** pk + sk-prefix to query every watched weekend in a tenant. */
export const resultPostsWatchListKey = (tenant: string) => ({
  pk: resultPostsPartitionPk(tenant),
  skPrefix: 'RESULTPOSTS#',
});

/**
 * Results-posts shared slide edits (headline / highlight / hidden) for one tenant and weekend,
 * keyed by the weekend's first day. Same partition as the download watches, so tenant erasure
 * and cohort clear remove both with one Query.
 */
export const resultPostsEditsKey = (tenant: string, from: string) => ({
  pk: resultPostsPartitionPk(tenant),
  sk: `RESULTPOSTEDITS#${from}`,
});

/** The medicoach sync puller's cursor (the last `nextCursor` it fully processed). */
export const syncCursorKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  sk: `SYNCCURSOR#${tenant}`,
});

/**
 * The sync's health for the admin page: when a run last succeeded / failed (and why). Written
 * on every run, quiet ones included — a quiet run leaves no SYNCLOG# row.
 */
export const syncHealthKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  sk: `SYNCHEALTH#${tenant}`,
});

/** One audit row per notable sync run: counts and outcomes only, never player refs. */
export const syncLogKey = (tenant: string, iso: string, id: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  sk: `SYNCLOG#${iso}#${id}`,
});

/** pk + sk-prefix to query a tenant's sync audit rows (newest last). */
export const syncLogsListKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  skPrefix: 'SYNCLOG#',
});

/**
 * Fixtures awaiting a medicoach carry (Connection Console, ADR 0020): one row per series
 * holding the fixture refs medicoach does not have. Written by the write path (new fixtures,
 * `unmapped` push answers) and replaced by the reconciliation against medicoach's check-refs.
 */
export const mcAwaitKey = (tenant: string, seriesId: string) => ({
  pk: tenantPrefix(tenant),
  sk: `MCAWAIT#${seriesId}`,
});

export const mcAwaitListKey = (tenant: string) => ({
  pk: tenantPrefix(tenant),
  skPrefix: 'MCAWAIT#',
});

/** The tenant's last awaiting-carry reconciliation against medicoach (when, reachable, totals). */
export const mcReconKey = (tenant: string) => ({
  pk: tenantPrefix(tenant),
  sk: 'MCRECON#',
});

/**
 * The per-tenant lease that serialises reconciliations (cron vs the console's "Check now"):
 * `{token, acquiredAt, expiresAt}`, taken by conditional put, released by a delete conditioned
 * on the holder's random `token`. `expiresAt` (epoch seconds) is also the table TTL attribute.
 */
export const mcReconLockKey = (tenant: string) => ({
  pk: tenantPrefix(tenant),
  sk: 'MCRECONLOCK#',
});

/** pk of the whole SYNC partition (cursor, logs, conflicts, outbox, report markers), for
 * erasure and cohort clearing. */
export const syncPartitionPk = (tenant: string) => `${tenantPrefix(tenant)}#SYNC`;

/**
 * An inbound medicoach schedule change held for admin review (Slice 3): its venue did not
 * resolve, or the in-season clash gate would refuse it. One row per fixture ref — the latest
 * proposal wins.
 */
export const syncConflictKey = (tenant: string, ref: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  sk: `SYNCCONFLICT#${ref}`,
});

export const syncConflictsListKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  skPrefix: 'SYNCCONFLICT#',
});

/**
 * The outbox (Slice 4): one row per fixture ref holding the LATEST smart-club schedule to
 * push to medicoach. Several edits before the next flush collapse onto the one row.
 */
export const pendingSyncKey = (tenant: string, ref: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  sk: `PENDINGSYNC#${ref}`,
});

export const pendingSyncListKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  skPrefix: 'PENDINGSYNC#',
});

/**
 * The PLAYER outbox (ADR 0019): one row per natural key (one person, tenant-wide) saying "this
 * player changed since `changedAt`". The row holds the key + timing only — the payload is
 * rebuilt from live data at flush — except an `erase` tombstone, whose source rows are gone.
 */
export const pendingPlayerSyncKey = (tenant: string, naturalKey: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  sk: `PENDINGPLAYERSYNC#${naturalKey}`,
});

export const pendingPlayerSyncListKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  skPrefix: 'PENDINGPLAYERSYNC#',
});

/**
 * A player push held for admin review (ADR 0019): medicoach answered `needs-review`, or the
 * flush found another smart-club person with the same name + dob. Holds medicoach candidates'
 * personal data, so it self-expires (`expiresAt`) and is deleted by resolve and by erasure.
 */
export const playerReviewKey = (tenant: string, naturalKey: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  sk: `PLAYERREVIEW#${naturalKey}`,
});

export const playerReviewsListKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  skPrefix: 'PLAYERREVIEW#',
});

/**
 * An admin's "these are different people" answer to a possible-duplicate review: the two
 * natural keys in sorted order. The flush-time guard never flags that pair again.
 */
export const playerDistinctKey = (tenant: string, a: string, b: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  sk: `PLAYERDISTINCT#${a < b ? `${a}#${b}` : `${b}#${a}`}`,
});

export const playerDistinctListKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  skPrefix: 'PLAYERDISTINCT#',
});

/**
 * A person the player sync must never send to medicoach (ADR 0019) — e.g. they deleted their
 * Match Centre account, a data-subject request the sync must not undo. Per natural key, so it
 * covers every club registration; their club registration in smart club is untouched. Erasure
 * deletes it (it names the person).
 */
export const playerSyncOptOutKey = (tenant: string, naturalKey: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  sk: `PLAYERSYNCOPTOUT#${naturalKey}`,
});

export const playerSyncOptOutListKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  skPrefix: 'PLAYERSYNCOPTOUT#',
});

/**
 * Sync ref v2 (contract §11): medicoach acknowledged this person's dual-write (an applied real
 * answer to a push that carried `refV2`), so it holds the alias `refV2 → ref`. Only then may the
 * person be sent v2-only. Per natural key; holds the acknowledged v2 key (a hash of the ID
 * number). In the SYNC partition, so tenant erasure takes it; deleted once an erase is applied.
 */
export const playerSyncRefV2AckKey = (tenant: string, naturalKey: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  sk: `PLAYERSYNCV2ACK#${naturalKey}`,
});

export const playerSyncRefV2AckListKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  skPrefix: 'PLAYERSYNCV2ACK#',
});

/**
 * Sync ref v2 (contract §11.2 `own-row`): an admin chose "Send with v2 ref only" for this person,
 * so every op goes out with the v2 ref as `ref` and no `refV2`. Per natural key; holds the v2
 * key (a hash of the ID number) and who/when. In the SYNC partition, so tenant erasure takes it;
 * deleted once an erase is applied.
 */
export const playerSyncV2OnlyMarkKey = (tenant: string, naturalKey: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  sk: `PLAYERSYNCV2ONLY#${naturalKey}`,
});

export const playerSyncV2OnlyMarkListKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  skPrefix: 'PLAYERSYNCV2ONLY#',
});

/**
 * A stored result whose captain's reports still have to be opened + notified. Written in the
 * same step as the result and deleted once that succeeded, so a failure is retried by the
 * next run instead of being lost (the puller never re-fires the hook for a replay).
 */
export const reportOpenKey = (tenant: string, ref: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  sk: `REPORTOPEN#${ref}`,
});

export const reportOpenListKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  skPrefix: 'REPORTOPEN#',
});

/**
 * Captain's reports: one partition per tenant holding every report
 * (`CAPREPORT#<seriesId>#<fixtureId>#<clubId>`), the `CR-YYYY-NNNN` counters and the NOTIFY#
 * send ledger. No gsi1/META listing — tenant erasure and cohort clear enumerate the whole
 * partition (`captainsReportPartitionPk`).
 */
export const captainsReportPartitionPk = (tenant: string) => `${tenantPrefix(tenant)}#CAPREPORT`;

export const captainsReportKey = (
  tenant: string,
  seriesId: string,
  fixtureId: string,
  clubId: string,
) => ({
  pk: captainsReportPartitionPk(tenant),
  sk: `CAPREPORT#${seriesId}#${fixtureId}#${clubId}`,
});

/** pk + sk-prefix to query every captain's report in a tenant. */
export const captainsReportsListKey = (tenant: string) => ({
  pk: captainsReportPartitionPk(tenant),
  skPrefix: 'CAPREPORT#',
});

/** The atomic per-tenant, per-year `CR-YYYY-NNNN` counter. */
export const captainsReportCounterKey = (tenant: string, year: string) => ({
  pk: captainsReportPartitionPk(tenant),
  sk: `COUNTER#CR#${year}`,
});

/**
 * One NOTIFY# ledger row per (report, audience): claimed with `attribute_not_exists` before a
 * send, so a replayed result or a retried run never notifies twice.
 */
export const captainsReportNotifyKey = (tenant: string, reportId: string, audience: string) => ({
  pk: captainsReportPartitionPk(tenant),
  sk: `NOTIFY#capreport#${reportId}#${audience}`,
});

// ── Pre-match squad requests (captain squad links) ──
// Same tenant partition as the captain's reports, so tenant erasure and cohort clear (which
// enumerate the whole partition) cover them; distinct sk prefixes keep every listing apart.

export const squadRequestKey = (
  tenant: string,
  seriesId: string,
  fixtureId: string,
  teamId: string,
) => ({
  pk: captainsReportPartitionPk(tenant),
  sk: `SQUADREQ#${seriesId}#${fixtureId}#${teamId}`,
});

export const squadRequestsListKey = (tenant: string) => ({
  pk: captainsReportPartitionPk(tenant),
  skPrefix: 'SQUADREQ#',
});

/** The squad notice ledger (clone of the report's NOTIFY#capreport# family). */
export const squadRequestNotifyKey = (tenant: string, requestId: string, audience: string) => ({
  pk: captainsReportPartitionPk(tenant),
  sk: `NOTIFY#squadreq#${requestId}#${audience}`,
});

/**
 * A club's designated captain for one team IN ONE COMPETITION (club/admin-set). Scoped by
 * competition because a club's sides can share one teamId across leagues (captain-scope.ts).
 * Legacy unscoped `TEAMCAPTAIN#<club>#<team>` rows are never read (ambiguous by
 * construction); erasure still scrubs them via the prefix list.
 */
export const teamCaptainKey = (tenant: string, clubId: string, teamId: string, scope: string) => ({
  pk: captainsReportPartitionPk(tenant),
  sk: `TEAMCAPTAIN#${clubId}#${teamId}#${scope}`,
});

export const teamCaptainsListKey = (tenant: string) => ({
  pk: captainsReportPartitionPk(tenant),
  skPrefix: 'TEAMCAPTAIN#',
});

/**
 * The team's last known captain in one competition (natural key + name; POPIA-approved
 * 2026-10-27). Same competition scoping and legacy rule as {@link teamCaptainKey}.
 */
export const teamLastCaptainKey = (
  tenant: string,
  clubId: string,
  teamId: string,
  scope: string,
) => ({
  pk: captainsReportPartitionPk(tenant),
  sk: `TEAMLASTCAPT#${clubId}#${teamId}#${scope}`,
});

export const teamLastCaptainsListKey = (tenant: string) => ({
  pk: captainsReportPartitionPk(tenant),
  skPrefix: 'TEAMLASTCAPT#',
});

/** A squad request still to open + notify (SYNC partition, like REPORTOPEN#). */
export const squadOpenKey = (tenant: string, requestId: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  sk: `SQUADOPEN#${requestId}`,
});

export const squadOpenListKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  skPrefix: 'SQUADOPEN#',
});

/** The §8 squad outbox (SYNC partition, like PENDINGSYNC#). */
export const pendingSquadSyncKey = (tenant: string, requestId: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  sk: `PENDINGSQUADSYNC#${requestId}`,
});

export const pendingSquadSyncListKey = (tenant: string) => ({
  pk: `${tenantPrefix(tenant)}#SYNC`,
  skPrefix: 'PENDINGSQUADSYNC#',
});

/**
 * Player document requests (admin "Request ID document"): one DOCREQ# row per player + docKey
 * in a dedicated tenant partition, so the admin console lists every request with ONE Query and
 * erasure finds a player's row by key (no scan). The sk carries the natural key (DB sort keys
 * already do — PLAYER#); the LINK never does: it carries only the random requestId, resolved via
 * the DOCREQLINK# pointer below. No gsi1/META listing — tenant/cohort/club/player erasure must
 * enumerate this partition explicitly (see repo.ts listDocRequestPartition).
 */
export const docRequestPartitionPk = (tenant: string) => `${tenantPrefix(tenant)}#DOCREQ`;

export const docRequestKey = (tenant: string, naturalKey: string, docKey: string) => ({
  pk: docRequestPartitionPk(tenant),
  sk: `DOCREQ#${naturalKey}#${docKey}`,
});

/** Token → request pointer: the signed link names only `requestId`. */
export const docRequestLinkKey = (tenant: string, requestId: string) => ({
  pk: docRequestPartitionPk(tenant),
  sk: `DOCREQLINK#${requestId}`,
});

/** The doc-request notice ledger (NOTIFY#docreq#<requestId>#<idempotencyKey>). */
export const docRequestNotifyKey = (tenant: string, requestId: string, idempotencyKey: string) => ({
  pk: docRequestPartitionPk(tenant),
  sk: `NOTIFY#docreq#${requestId}#${idempotencyKey}`,
});

/**
 * The WhatsApp status webhook's lookup: Meta posts statuses by message id (wamid) with no
 * tenant, so each captain's-report WhatsApp send writes `WAMSG#<wamid>` → its report. Global
 * (not tenant-prefixed) and self-expiring (`expiresAt`); it holds ids only, no PII.
 */
export const whatsappMessageKey = (wamid: string) => ({
  pk: `WAMSG#${wamid}`,
  sk: 'WAMSG',
});

/**
 * One-off broadcast delivery records (send-dolphins-welcome-broadcast.ts): one partition per run
 * (`<tenant>#BCAST#<runId>`), one `WA#<wamid>` row per WhatsApp message sent, updated by the
 * status webhook via a `WAMSG#<wamid>` lookup of kind 'broadcast'. The run ids are chosen by the
 * script (a timestamp), so they cannot be derived; every delivery write therefore also writes a
 * run pointer in the tenant's `BCASTRUNS` partition ({@link broadcastRunPointerKey}), and tenant
 * erasure walks the runs through it. Rows written before the pointer existed are not listed and
 * self-expire (`expiresAt`, 180 days); erase-tenant says so.
 */
export const broadcastPartitionPk = (tenant: string, runId: string) =>
  `${tenantPrefix(tenant)}#BCAST#${runId}`;

/** The tenant's broadcast run pointers: one `RUN#<runId>` row per run, ids and times only. */
export const broadcastRunsPk = (tenant: string) => `${tenantPrefix(tenant)}#BCASTRUNS`;

export const broadcastRunPointerKey = (tenant: string, runId: string) => ({
  pk: broadcastRunsPk(tenant),
  sk: `RUN#${runId}`,
});

export const broadcastDeliveryKey = (tenant: string, runId: string, wamid: string) => ({
  pk: broadcastPartitionPk(tenant, runId),
  sk: `WA#${wamid}`,
});

/**
 * Platform audit trail. Every row of an entry lives in ONE month partition, so an entry is
 * written atomically and a tenant's history is enumerable month by month without a scan:
 * pk `TENANT#<t>#AUDIT#<yyyy-mm>` (platform actions with no tenant: `PLATFORM#AUDIT#<yyyy-mm>`).
 *
 *   A#<iso>#<id>                       headline (feed, newest first)
 *   D#<iso>#<id>                       detail (field changes + mentions)
 *   E#<type>#<entityId>#<iso>#<id>     entity pointer (record history; erasure scrub)
 *   C#<clubId>#<iso>#<id>              club pointer (club history; club erasure)
 *   U#<actorKey>#<iso>#<id>            actor pointer ("everything by this person")
 *
 * Ids are escaped with {@link encodeAuditKeyPart} (composite ids such as series + fixture carry
 * `#`), so a `begins_with` on `E#<type>#<id>#` can never match a different id. An id longer than
 * {@link AUDIT_KEY_ID_MAX_BYTES} once escaped is truncated and suffixed with a hash of the whole
 * id ({@link auditKeyId}), keeping every sort key under DynamoDB's 1,024-byte limit; the row
 * bodies keep the full id. No gsi1/META listing: tenant erasure enumerates the month partitions
 * (see repo.listAuditKeys).
 */
export const auditPartitionPk = (tenant: string, month: string) =>
  tenant === PLATFORM_TENANT ? `PLATFORM#AUDIT#${month}` : `${tenantPrefix(tenant)}#AUDIT#${month}`;

/** Escape `%` and `#` so an id can sit between `#` separators in a sort key. */
export const encodeAuditKeyPart = (s: string) => s.replace(/%/g, '%25').replace(/#/g, '%23');

/** Longest escaped id a pointer sort key carries verbatim (bytes). */
export const AUDIT_KEY_ID_MAX_BYTES = 200;

/**
 * An id as it sits in a pointer sort key: escaped, and when that is over
 * {@link AUDIT_KEY_ID_MAX_BYTES}, its first 150 bytes plus `%h` and a SHA-256 prefix of the
 * whole id. An escaped id only carries `%` as `%25` / `%23`, so a hashed key can never equal one
 * kept verbatim. Deterministic, so writers and readers derive the same key.
 */
export function auditKeyId(id: string): string {
  const enc = encodeAuditKeyPart(id);
  if (Buffer.byteLength(enc, 'utf8') <= AUDIT_KEY_ID_MAX_BYTES) return enc;
  let head = enc.slice(0, 150);
  while (Buffer.byteLength(head, 'utf8') > 150) head = head.slice(0, -1);
  return `${head}%h${createHash('sha256').update(id).digest('hex').slice(0, 32)}`;
}

/** The `yyyy-mm` partition an ISO instant falls in. */
export const auditMonthOf = (iso: string) => iso.slice(0, 7);

const auditTail = (at: string, id: string) => `${at}#${auditKeyId(id)}`;

export const auditHeadlineKey = (tenant: string, at: string, id: string) => ({
  pk: auditPartitionPk(tenant, auditMonthOf(at)),
  sk: `A#${auditTail(at, id)}`,
});

export const auditDetailKey = (tenant: string, at: string, id: string) => ({
  pk: auditPartitionPk(tenant, auditMonthOf(at)),
  sk: `D#${auditTail(at, id)}`,
});

/** sk prefix of one record's pointers (`begins_with` across month partitions). */
export const auditEntityPointerPrefix = (type: string, entityId: string) =>
  `E#${auditKeyId(type)}#${auditKeyId(entityId)}#`;

export const auditEntityPointerKey = (
  tenant: string,
  type: string,
  entityId: string,
  at: string,
  id: string,
) => ({
  pk: auditPartitionPk(tenant, auditMonthOf(at)),
  sk: `${auditEntityPointerPrefix(type, entityId)}${auditTail(at, id)}`,
});

export const auditClubPointerPrefix = (clubId: string) => `C#${auditKeyId(clubId)}#`;

export const auditClubPointerKey = (tenant: string, clubId: string, at: string, id: string) => ({
  pk: auditPartitionPk(tenant, auditMonthOf(at)),
  sk: `${auditClubPointerPrefix(clubId)}${auditTail(at, id)}`,
});

export const auditActorPointerPrefix = (actorKey: string) => `U#${auditKeyId(actorKey)}#`;

export const auditActorPointerKey = (tenant: string, actorKey: string, at: string, id: string) => ({
  pk: auditPartitionPk(tenant, auditMonthOf(at)),
  sk: `${auditActorPointerPrefix(actorKey)}${auditTail(at, id)}`,
});

/** Prefix used to erase an entire tenant's non-user items. */
export const tenantErasurePrefix = (tenant: string) => `${tenantPrefix(tenant)}#`;
