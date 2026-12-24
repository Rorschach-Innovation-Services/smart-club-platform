/**
 * Cloudflare Turnstile on the public forms (security plan Task 1.2): club signup, official
 * signup and player registration. The widget solves a challenge (usually invisibly) and hands
 * back a token, which the form sends as `turnstileToken`; the API checks it with Cloudflare
 * (packages/api/src/turnstile.ts).
 *
 * The site key is public and baked in at build time (`VITE_TURNSTILE_SITE_KEY`, from the
 * `TurnstileSiteKey` SST secret). With no site key the widget renders nothing and the forms
 * send no token: the API then passes the check only if its own secret is unset too.
 *
 * A token is single-use and lasts five minutes: after a refused submit, remount the widget
 * (change its `key`) to get a fresh one.
 */
import { useEffect, useRef, useState } from 'react';

const SITE_KEY: string = (import.meta.env.VITE_TURNSTILE_SITE_KEY as string | undefined) ?? '';
const SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

/** Whether this build shows the widget (so a form must wait for its token). */
export const turnstileEnabled = (): boolean => SITE_KEY.trim() !== '';

/** The forms' actions; the API refuses a token solved for another form. */
export type TurnstileAction = 'club-signup' | 'official-signup' | 'player-registration';

interface TurnstileApi {
  render: (
    el: HTMLElement,
    opts: {
      sitekey: string;
      action: string;
      callback: (token: string) => void;
      'expired-callback': () => void;
      'error-callback': () => void;
    },
  ) => string;
  remove: (widgetId: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let scriptLoad: Promise<TurnstileApi> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  scriptLoad ??= new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = SCRIPT_URL;
    script.async = true;
    script.defer = true;
    // On either failure forget this attempt and drop its tag, so Retry loads the script afresh.
    const fail = (why: string) => {
      scriptLoad = null;
      script.remove();
      reject(new Error(why));
    };
    script.onload = () =>
      window.turnstile ? resolve(window.turnstile) : fail('turnstile missing');
    script.onerror = () => fail('turnstile script failed to load');
    document.head.appendChild(script);
  });
  return scriptLoad;
}

export function TurnstileWidget({
  action,
  onToken,
}: {
  action: TurnstileAction;
  /** The solved token, or null when it expired or the challenge failed. */
  onToken: (token: string | null) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const report = useRef(onToken);
  report.current = onToken;
  // A failed script load leaves no widget, so the form would wait for a token forever.
  // Say so and offer Retry (which bumps `attempt` to rerun the effect).
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!turnstileEnabled()) return;
    let widgetId: string | undefined;
    let gone = false;
    loadTurnstile().then(
      (api) => {
        if (gone || !box.current) return;
        widgetId = api.render(box.current, {
          sitekey: SITE_KEY,
          action,
          callback: (t) => report.current(t),
          'expired-callback': () => report.current(null),
          'error-callback': () => report.current(null),
        });
      },
      () => {
        if (gone) return;
        setFailed(true);
        report.current(null);
      },
    );
    return () => {
      gone = true;
      if (widgetId && window.turnstile) window.turnstile.remove(widgetId);
    };
  }, [action, attempt]);

  if (!turnstileEnabled()) return null;
  if (failed)
    return (
      <div role="alert" style={{ minHeight: 65 }}>
        The security check could not load. Check your connection, then{' '}
        <button
          type="button"
          className="btn btn-outline btn-sm"
          onClick={() => {
            setFailed(false);
            setAttempt((n) => n + 1);
          }}
        >
          Retry
        </button>
      </div>
    );
  return <div ref={box} style={{ minHeight: 65 }} />;
}

/** The message for a refused bot check (API 403 `bot_check_failed` / 503 `bot_check_unavailable`). */
export function botCheckMessage(code: string | undefined): string | null {
  if (code === 'bot_check_failed')
    return 'The security check did not pass. Please complete it again and resubmit.';
  if (code === 'bot_check_unavailable')
    return 'The security check is unavailable right now. Please try again in a minute.';
  return null;
}
