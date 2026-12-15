/**
 * Operator console — Scouting & Talent ID for one client (/platform/tenants/:slug/scouting,
 * ADR 0025). This module is the light host: the crumb, the flag check and the loaders. The
 * dashboards themselves (src/scouting, ~30k lines) load as their own chunk on first visit, and
 * the data page (uploads, settings) is lazy too — neither is in the main bundle.
 *
 * The /platform portal is operator-only (isOperator, routing.ts); every scouting route on the
 * API is operator-only as well and answers 403 `scouting_disabled` while the client's
 * `scouting` flag is off.
 */
import { lazy, Suspense, useCallback, useMemo, type CSSProperties } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { qk } from './query';
import * as api from './api';
import { ApiError } from './api';
import { Btn, Icon } from './atoms';
import { possessive } from './scouting/possessive';
import type { ScoutingLoaders } from './scouting';

const ScoutingApp = lazy(() => import('./scouting').then((m) => ({ default: m.ScoutingApp })));

const MUTED: CSSProperties = { color: 'var(--muted)', fontSize: 13 };

/** The platform api as the scouting provider's loaders, for one client. */
export function scoutingLoaders(slug: string): ScoutingLoaders {
  return {
    getSourcePage: (part, cursor) => api.platformScoutingSource(slug, part, cursor),
    listFiles: () => api.platformScoutingFiles(slug),
    fetchFileText: (url) => api.fetchScoutingFileText(url),
    getSettings: () => api.platformScoutingSettings(slug),
    getLists: () => api.platformScoutingLists(slug),
    changeList: (list, change) => api.platformScoutingChangeList(slug, list, change),
  };
}

/** The API's answer while the client's `scouting` flag is off. */
export const isScoutingDisabled = (e: unknown) =>
  e instanceof ApiError && e.status === 403 && e.code === 'scouting_disabled';

/**
 * Whether a failed settings read (the flag check) takes the page down: a 403 or 404 always
 * (the flag is off, the client is gone, or no access); anything else only when nothing has ever
 * loaded. A failed background refetch with settings in hand leaves the page up, with a note.
 */
export const gateBlocks = (q: { isError: boolean; error: unknown; data: unknown }) =>
  q.isError &&
  (q.data === undefined ||
    (q.error instanceof ApiError && (q.error.status === 403 || q.error.status === 404)));

/** "Couldn't refresh …" — the page stays on what was loaded. */
export function RefreshFailed({ name }: { name: string }) {
  return (
    <p style={{ ...MUTED, marginTop: 0 }} role="status">
      Couldn’t refresh {possessive(name)} scouting settings — showing the ones loaded earlier.
    </p>
  );
}

/** The client's display name, as the rest of the operator console shows it. */
export function useClientName(slug: string): string {
  const configQ = useQuery({
    queryKey: qk.platformTenant(slug),
    queryFn: () => api.platformGetTenant(slug),
    retry: 0,
  });
  return configQ.data?.branding?.name ?? slug;
}

/** "Scouting is off for <client>", with the way to turn it on. */
export function ScoutingOff({ slug, name }: { slug: string; name: string }) {
  const navigate = useNavigate();
  return (
    <div className="insights-callout warn" role="alert" style={{ marginTop: 12 }}>
      <strong>Scouting is off for {name}.</strong> Turn on <em>Scouting &amp; Talent ID</em> under
      Features in the client&apos;s settings to use it.
      <div style={{ marginTop: 10 }}>
        <Btn tone="outline" size="sm" onClick={() => navigate(`/platform/tenants/${slug}`)}>
          Open {name} settings
        </Btn>
      </div>
    </div>
  );
}

/** Crumb and actions above the dashboards (the dashboards carry their own title). */
function ScoutingCrumb({ slug, name, data }: { slug: string; name: string; data: boolean }) {
  const navigate = useNavigate();
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        flexWrap: 'wrap',
        marginBottom: 8,
      }}
    >
      <div className="ph-crumb">Platform / Clients / {name} / Scouting</div>
      <div style={{ display: 'inline-flex', gap: 8 }}>
        {data && (
          <Btn
            tone="outline"
            size="sm"
            icon={Icon.Upload}
            onClick={() => navigate(`/platform/tenants/${slug}/scouting/data`)}
          >
            Data &amp; settings
          </Btn>
        )}
        <Btn tone="outline" size="sm" onClick={() => navigate(`/platform/tenants/${slug}`)}>
          Client settings
        </Btn>
      </div>
    </div>
  );
}

/** The data page's anchor for the scouting settings. */
export const SETTINGS_ANCHOR = 'scouting-settings';

export function ScoutingPage({ userEmail }: { userEmail?: string } = {}) {
  const { slug = '' } = useParams();
  const navigate = useNavigate();
  const name = useClientName(slug);
  // The flag check: the same query (and key) the scouting provider reads its settings with,
  // so it is answered once. A 403 here means the client's flag is off.
  const gateQ = useQuery({
    queryKey: qk.platformScoutingSettings(slug),
    queryFn: () => api.platformScoutingSettings(slug),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const loaders = useMemo(() => scoutingLoaders(slug), [slug]);
  const openData = useCallback(
    (section?: 'settings') =>
      navigate(
        `/platform/tenants/${slug}/scouting/data${section === 'settings' ? `#${SETTINGS_ANCHOR}` : ''}`,
      ),
    [navigate, slug],
  );

  if (gateQ.isPending)
    return (
      <div>
        <ScoutingCrumb slug={slug} name={name} data={false} />
        <p style={MUTED}>Loading {name} scouting…</p>
      </div>
    );
  if (gateBlocks(gateQ)) {
    const e = gateQ.error;
    return (
      <div>
        <ScoutingCrumb slug={slug} name={name} data={false} />
        {isScoutingDisabled(e) ? (
          <ScoutingOff slug={slug} name={name} />
        ) : (
          <p style={MUTED} role="alert">
            {e instanceof ApiError && e.status === 404
              ? `No client with slug “${slug}”.`
              : `Could not load ${name} scouting — refresh to retry.`}
          </p>
        )}
      </div>
    );
  }
  return (
    <div>
      <ScoutingCrumb slug={slug} name={name} data />
      {gateQ.isError && <RefreshFailed name={name} />}
      <Suspense fallback={<p style={MUTED}>Loading the scouting dashboards…</p>}>
        <ScoutingApp
          slug={slug}
          loaders={loaders}
          onOpenData={openData}
          operatorEmail={userEmail}
        />
      </Suspense>
    </div>
  );
}
