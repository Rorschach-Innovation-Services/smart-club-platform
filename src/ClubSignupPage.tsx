/**
 * Public club self-registration page — the target of the tenant-wide signup link
 * the admin shares (`/signup?t=<token>`). No auth. Validates the token, then one
 * submit files a PENDING signup and the rep's passwordless login server-side: the club
 * and the rep's access exist only once the office approves it, and the office can approve
 * only after the rep has signed in once with the emailed code (that proves the email).
 * The token is taken off the URL on load and sent in the POST body (linkToken.ts). The
 * same link doubles as the way back in: "Already registered? Sign in" routes to
 * the normal OTP login with the email pre-filled (Login.jsx reads ?email=).
 */
import { useEffect, useRef, useState } from 'react';
import type { ReactNode, ChangeEventHandler } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { qk } from './query';
import { getClubSignup, submitClubSignup, getTenant, normalizeZaCell, ApiError } from './api';
import { useAuth, membershipFor } from './auth';
import { useSeasonLabel, useVertical } from './branding';
import { useLinkToken } from './linkToken';
import { TurnstileWidget, botCheckMessage, turnstileEnabled } from './TurnstileWidget';

/**
 * Which CTA the done view shows for an already-signed-in visitor:
 * 'admin'  — admin membership → straight to the admin console;
 * 'club'   — rep whose refreshed clubIds include the new club → open it;
 * null     — no membership / refresh hasn't landed → plain sign-in fallback.
 * Pure so vitest can table-test the branches.
 */
export function signupDoneCta(membership, clubId) {
  if (!membership) return null;
  if (membership.role === 'admin') return 'admin';
  if (clubId && (membership.clubIds ?? []).includes(clubId)) return 'club';
  return null;
}

export function ClubSignupPage() {
  const navigate = useNavigate();
  const token = useLinkToken();

  // Branding for the header/footer — same cached query the app shell uses.
  const tenantQuery = useQuery({ queryKey: qk.tenant(), queryFn: getTenant, retry: 0 });
  const branding = tenantQuery.data?.branding;
  // The host's internal tenant ID (ADR 0024: the host label can differ), from the same payload.
  const hostTenantId = tenantQuery.data?.tenant ?? null;

  // Signed-in visitors (e.g. a rep registering a second club) get their session
  // refreshed after submit so the new membership lands without a sign-out.
  const auth = useAuth();
  // Vertical nouns (club/school, union/league) + the tenant's display season label.
  const t = useVertical().terms;
  const seasonLabel = useSeasonLabel();

  const [state, setState] = useState('loading'); // loading | ready | invalid | expired | done
  const [orgName, setOrgName] = useState('');
  // The link's tenant (from the GET) — the done view only offers signed-in CTAs
  // when it matches the host's active tenant (a multi-union user signed into
  // union B opening union A's link must get the plain sign-in fallback).
  const [tenant, setTenant] = useState('');
  const [districts, setDistricts] = useState([]);
  const [form, setForm] = useState({
    repName: '',
    repEmail: '',
    repCell: '',
    clubName: '',
    district: '',
  });
  const [done, setDone] = useState(null); // { clubId, clubName, email, replayed, status }
  const [error, setError] = useState('');
  const [nameError, setNameError] = useState('');
  const [cellError, setCellError] = useState('');
  const [busy, setBusy] = useState(false);
  // The Turnstile answer (null until solved); `botKey` remounts the widget for a fresh one.
  const [botToken, setBotToken] = useState(null);
  const [botKey, setBotKey] = useState(0);

  useEffect(() => {
    let live = true;
    (async () => {
      if (!token) {
        setState('invalid');
        return;
      }
      try {
        const r = await getClubSignup(token);
        if (!live) return;
        setOrgName(r.orgName || '');
        setTenant(r.tenant || '');
        setDistricts(r.districts || []);
        setState('ready');
      } catch (err) {
        if (live) setState(err instanceof ApiError && err.status === 410 ? 'expired' : 'invalid');
      }
    })();
    return () => {
      live = false;
    };
  }, [token]);

  // PreTokenGen's membership read is eventually consistent: the forced refresh in
  // submit can mint a token that predates the new membership. If the done view is
  // showing the fallback to a signed-in rep on this tenant's host, retry the
  // refresh ONCE after ~1s (the live context re-renders the CTA when it lands).
  const retriedRefresh = useRef(false);
  useEffect(() => {
    if (state !== 'done' || !done?.clubId || retriedRefresh.current) return;
    if (auth.status !== 'signedIn' || tenant !== hostTenantId) return;
    if (signupDoneCta(membershipFor(auth.memberships, tenant), done.clubId)) return;
    // Mark "retried" only when the timer actually fires — a dep change mid-wait
    // (context identity churn) cancels and reschedules rather than losing the retry.
    const t = setTimeout(() => {
      retriedRefresh.current = true;
      auth.refreshSession?.().catch(() => false);
    }, 1000);
    return () => clearTimeout(t);
  }, [state, done, tenant, hostTenantId, auth]);

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  // Sign-in is the normal OTP login at "/" — carry the typed email so it's pre-filled.
  const gotoSignIn = (email) => navigate(email ? `/?email=${encodeURIComponent(email)}` : '/');

  async function submit(e) {
    e.preventDefault();
    setError('');
    setNameError('');
    setCellError('');
    const email = form.repEmail.trim().toLowerCase();
    // Cell is optional, but a non-empty value must normalize (same rule as the
    // server) — send the canonical 0XXXXXXXXX form, never the raw input.
    const rawCell = form.repCell.trim();
    const cell = rawCell ? normalizeZaCell(rawCell) : undefined;
    if (rawCell && !cell) {
      setCellError('Enter a valid South African cell number, e.g. 083 555 0001.');
      return;
    }
    setBusy(true);
    try {
      const res = await submitClubSignup(
        token,
        {
          clubName: form.clubName.trim(),
          district: form.district,
          repName: form.repName.trim(),
          repEmail: email,
          repCell: cell,
        },
        botToken ?? undefined,
      );
      // Already signed in (e.g. a rep adding a second club): force a token re-mint. If this
      // is the same person as the signup's email, that mint confirms the email for the
      // office's approval (PreTokenGen). Failure is harmless; never block the done screen.
      if (auth.status === 'signedIn') {
        await auth.refreshSession?.().catch(() => false);
      }
      // 202 { clubId, clubName, email, status: 'pending' }; a 200 replay { clubId, replayed,
      // status } where 'active' means the club was already approved.
      setDone({
        clubId: res?.clubId ?? null,
        clubName: res?.clubName ?? form.clubName.trim(),
        email: res?.email ?? email,
        replayed: !!res?.replayed,
        status: res?.status === 'active' ? 'active' : 'pending',
      });
      setState('done');
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      const bot = botCheckMessage(err instanceof ApiError ? err.code : undefined);
      // A Turnstile token is single-use: any refused submit needs a fresh one.
      setBotToken(null);
      setBotKey((k) => k + 1);
      if (bot) {
        setError(bot);
      } else if (status === 410) {
        setState('expired');
      } else if (status === 409 && err.code === 'name_taken') {
        // A different club owns this name; never route to sign-in here.
        setNameError(`A ${t.club} with that name is already registered — choose a different name.`);
      } else if (status === 429) {
        setError('Too many signups right now — try again in a little while.');
      } else if (status === 404) {
        // Link rotated/revoked while the form was open.
        setState('invalid');
      } else {
        setError(err?.message || 'Could not submit. Please try again.');
      }
    } finally {
      setBusy(false);
    }
  }

  if (state === 'loading') {
    return <Frame branding={branding}>Checking your signup link…</Frame>;
  }

  if (state === 'expired') {
    return (
      <Frame branding={branding}>
        <h1 className="ps-title" style={{ fontSize: 22 }}>
          Link expired
        </h1>
        <p className="ps-desc">
          Signup links work for 30 days. Ask the {t.union} office for a new signup link.
        </p>
        <SignInLink onClick={() => gotoSignIn(form.repEmail.trim())} />
      </Frame>
    );
  }

  if (state === 'invalid') {
    return (
      <Frame branding={branding}>
        <h1 className="ps-title" style={{ fontSize: 22 }}>
          Link not valid
        </h1>
        <p className="ps-desc">
          This link isn&apos;t valid any more — ask the {t.union} office for the current signup
          link.
        </p>
        <SignInLink onClick={() => gotoSignIn(form.repEmail.trim())} />
      </Frame>
    );
  }

  if (state === 'done') {
    // Signed-in CTAs only when this link's tenant is the host's active tenant (by internal
    // ID: the host label can differ since ADR 0024) —
    // a multi-union user on the wrong host gets the plain sign-in fallback (a
    // navigate would drop them into the wrong union's shell).
    const membership =
      auth.status === 'signedIn' && tenant && tenant === hostTenantId
        ? membershipFor(auth.memberships, tenant)
        : null;
    const cta = signupDoneCta(membership, done.clubId);
    const pending = done.status === 'pending';
    const office = `the ${orgName || t.union} office`;
    return (
      <Frame branding={branding}>
        <h1 className="ps-title" style={{ fontSize: 22 }}>
          {pending
            ? done.replayed
              ? 'Already waiting for approval'
              : 'Signup received'
            : 'Already registered'}
        </h1>
        <p className="ps-desc">
          {pending
            ? `${done.clubName} is waiting for ${office} to approve it. Sign in once now with ${done.email}: we email you a one-time code, and entering it confirms the address is yours. The office can approve your ${t.club} only after that. You'll see your ${t.club} when you sign in after the approval.`
            : `${done.clubName} was already registered with this email — you're all set to sign in.`}{' '}
          {cta === null &&
            !pending &&
            "Sign-in is passwordless: enter your email and we'll email you a one-time code."}
        </p>
        {cta === 'admin' && (
          <button
            className="btn btn-teal"
            type="button"
            onClick={() => navigate('/')}
            style={{ width: '100%', marginTop: 8 }}
          >
            Open the admin console
          </button>
        )}
        {cta === 'club' && (
          <>
            <button
              className="btn btn-teal"
              type="button"
              onClick={() => navigate(`/club/${done.clubId}`)}
              style={{ width: '100%', marginTop: 8 }}
            >
              Go to {done.clubName}
            </button>
            <p
              style={{
                fontSize: 12,
                color: 'var(--muted-on-dark)',
                marginTop: 14,
                lineHeight: 1.5,
              }}
            >
              You&apos;re signed in and your session was refreshed — the new {t.club} is ready.
            </p>
          </>
        )}
        {cta === null && (
          <>
            <button
              className="btn btn-teal"
              type="button"
              onClick={() => gotoSignIn(done.email)}
              style={{ width: '100%', marginTop: 8 }}
            >
              Continue to sign in
            </button>
            <p
              style={{
                fontSize: 12,
                color: 'var(--muted-on-dark)',
                marginTop: 14,
                lineHeight: 1.5,
              }}
            >
              {pending
                ? `Already signed in on this device? Once the office approves, sign out and back in to see your new ${t.club}.`
                : `Already signed in on this device? Sign out and back in to see your new ${t.club}.`}
            </p>
          </>
        )}
      </Frame>
    );
  }

  return (
    <Frame branding={branding} wide>
      <div className="ps-eyebrow">{t.Club} registration</div>
      <h1 className="ps-title" style={{ fontSize: 24 }}>
        {orgName || `Register your ${t.club}`}
      </h1>
      <p className="ps-desc" style={{ marginBottom: 18 }}>
        Register your {t.club} for the {seasonLabel} season. You&apos;ll sign in with your email —
        no password needed.
      </p>
      <form onSubmit={submit} style={{ display: 'grid', gap: 12 }}>
        <Field label="Your name" required value={form.repName} onChange={set('repName')} />
        <Row>
          <Field
            label="Email"
            type="email"
            required
            value={form.repEmail}
            onChange={set('repEmail')}
          />
          <div>
            <Field label="Cell" value={form.repCell} onChange={set('repCell')} />
            {cellError && (
              <div style={{ color: 'var(--danger-on-dark)', fontSize: 12.5, marginTop: 4 }}>
                {cellError}
              </div>
            )}
          </div>
        </Row>
        <Field label={`${t.Club} name`} required value={form.clubName} onChange={set('clubName')} />
        {nameError && (
          <div style={{ color: 'var(--danger-on-dark)', fontSize: 12.5, marginTop: -8 }}>
            {nameError}
          </div>
        )}
        <label style={{ display: 'block' }}>
          <span className="reg-label">
            District<span className="req">*</span>
          </span>
          <select
            className="field-select"
            required
            value={form.district}
            onChange={set('district')}
            style={{ width: '100%', fontSize: 16 }}
          >
            <option value="" disabled>
              Select a district…
            </option>
            {districts.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </label>
        <p style={{ fontSize: 12.5, color: 'var(--muted-on-dark)', lineHeight: 1.5, margin: 0 }}>
          By registering, you agree the {t.union} may store these details to administer your{' '}
          {t.club}&apos;s affiliation.
        </p>
        {districts.length === 0 && (
          // A freshly created client has districts: [] until the operator configures
          // them — the POST would 400 every district, so say so instead of a dead form.
          <div style={{ color: 'var(--danger-on-dark)', fontSize: 12.5 }}>
            {t.Club} signup isn&apos;t open yet — the {t.union} hasn&apos;t configured its
            districts. Contact the {t.union} office.
          </div>
        )}
        <TurnstileWidget key={botKey} action="club-signup" onToken={setBotToken} />
        {error && <div style={{ color: 'var(--danger-on-dark)', fontSize: 12.5 }}>{error}</div>}
        <button
          className="btn btn-teal"
          type="submit"
          disabled={busy || districts.length === 0 || (turnstileEnabled() && !botToken)}
          style={{ width: '100%', marginTop: 4 }}
        >
          {busy ? 'Registering…' : `Register ${t.club}`}
        </button>
      </form>
      <SignInLink onClick={() => gotoSignIn(form.repEmail.trim())} />
    </Frame>
  );
}

function SignInLink({ onClick }: { onClick: () => void }) {
  return (
    <div
      style={{ marginTop: 16, textAlign: 'center', fontSize: 12.5, color: 'var(--muted-on-dark)' }}
    >
      Already registered?{' '}
      <button
        type="button"
        onClick={onClick}
        style={{
          background: 'none',
          border: 'none',
          padding: 0,
          font: 'inherit',
          color: 'var(--green-bright)',
          textDecoration: 'underline',
          cursor: 'pointer',
        }}
      >
        Sign in
      </button>
    </div>
  );
}

function Frame({
  branding,
  children,
  wide,
}: {
  branding?: { logoUrl?: string; name?: string; copy?: Record<string, string> } | null;
  children?: ReactNode;
  wide?: boolean;
}) {
  return (
    <div className="ps-screen">
      <div className="ps-brand">
        {branding?.logoUrl && (
          <img className="ps-brand-logo" src={branding.logoUrl} alt={branding?.name ?? 'Logo'} />
        )}
        <div
          className="ps-eyebrow"
          style={{ margin: 0, color: 'rgba(255,255,255,0.6)', fontSize: 11 }}
        >
          {branding?.copy?.tagline ?? 'Smart Club Integration'}
        </div>
      </div>
      <div className="ps-cards" style={{ justifyContent: 'center' }}>
        <div className="ps-card reg-card" style={{ maxWidth: wide ? 520 : 420, cursor: 'default' }}>
          {children}
        </div>
      </div>
      <div className="ps-footer">
        <span>{branding?.name ?? 'Smart Club'}</span>
        <span className="dot" />
        <span>{branding?.copy?.footer ?? 'Powered by Medicoach'}</span>
      </div>
    </div>
  );
}

function Row({ children }: { children?: ReactNode }) {
  return <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>{children}</div>;
}

function Field({
  label,
  type = 'text',
  required,
  value,
  onChange,
}: {
  label: ReactNode;
  type?: string;
  required?: boolean;
  value: string;
  onChange: ChangeEventHandler<HTMLInputElement>;
}) {
  return (
    <label style={{ display: 'block' }}>
      <span className="reg-label">
        {label}
        {required && <span className="req">*</span>}
      </span>
      <input
        className="field-input"
        type={type}
        required={required}
        value={value}
        onChange={onChange}
        style={{ width: '100%', fontSize: 16 }}
      />
    </label>
  );
}
