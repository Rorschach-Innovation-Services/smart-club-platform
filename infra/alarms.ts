/**
 * Security alarm settings that `sst.config.ts` reads (security plan Phase 0, Task 0.3). Pure, so
 * `src/securityAlarms.test.ts` can check them without running a deploy.
 */

/** Thrown when a prod deploy has no alarm recipient: every alarm would go nowhere. */
export class AlarmEmailMissingError extends Error {
  constructor(stage: string) {
    super(
      `ALARM_EMAIL is not set for stage "${stage}". A deploy without it deletes the alarm email ` +
        'subscription, so every security alarm (CanaryTouched included) publishes to a topic ' +
        'with no subscriber. Run: ALARM_EMAIL=devops@medicoach.co.za npm run deploy',
    );
    this.name = 'AlarmEmailMissingError';
  }
}

/**
 * The alarm recipient for a deploy. Prod REFUSES to deploy without one: the subscription only
 * exists while the variable is set, so a deploy from a shell without it would silently remove
 * alarm delivery. Other stages may go without (a warning is printed) and get no subscription.
 */
export function alarmEmailFor(
  stage: string,
  env: Record<string, string | undefined>,
  warn: (msg: string) => void = console.warn,
): string | undefined {
  const email = env.ALARM_EMAIL?.trim();
  if (email) return email;
  if (stage === 'prod') throw new AlarmEmailMissingError(stage);
  warn(`ALARM_EMAIL is not set: stage "${stage}" gets no security alarm email.`);
  return undefined;
}

/** One alarm on a custom EMF metric (packages/api/src/metrics.ts, namespace SmartClub). */
export interface CustomMetricAlarm {
  /** The Pulumi resource name (also the alarm's name in the console). */
  name: string;
  description: string;
  /**
   * Must be a metric the API emits: a value of METRICS in packages/api/src/metrics.ts, or of a
   * module's own metric map that the module passes to emitMetric (src/securityAlarms.test.ts).
   */
  metricName: string;
  /** Dimensions besides Stage. */
  dimensions?: Record<string, string>;
  period: number;
  threshold: number;
}

/**
 * The alarms on the API's own metrics. Thresholds are starting points for a small union platform,
 * not tuned values.
 */
export const CUSTOM_METRIC_ALARMS: readonly CustomMetricAlarm[] = [
  // Registration cross-club lookups: the public link (Via=link) is the abuse path and gets a
  // tight threshold; the total also covers chair bulk imports, so it is loose.
  {
    name: 'RegistrationLookupLinkVolume',
    description: 'Public-link registrations (cross-club ID lookups) spiked',
    metricName: 'RegistrationLookup',
    dimensions: { Via: 'link' },
    period: 900,
    threshold: 60,
  },
  {
    name: 'RegistrationLookupVolume',
    description: 'Registration cross-club ID lookups spiked (all paths)',
    metricName: 'RegistrationLookup',
    period: 900,
    threshold: 1500,
  },
  // POST /clubs/:id/clearances is an ID-number oracle (404 vs found): count every attempt.
  {
    name: 'ClearanceRequestVolume',
    description: 'Clearance requests (POST /clubs/:id/clearances) spiked',
    metricName: 'ClearanceRequest',
    period: 900,
    threshold: 40,
  },
  // A chair roster parse looks every row up against every club and names the club an ID number
  // is at. The metric's value is the row count. A real club roster is a few hundred rows, parsed
  // a handful of times while the chair fixes it; thousands of rows in an hour is a bulk lookup.
  {
    name: 'RosterParseRowsVolume',
    description: 'Chair roster parses (POST /clubs/:id/roster/parse) looked up many ID numbers',
    metricName: 'RosterParseRows',
    period: 3600,
    threshold: 3000,
  },
  // Any canary touch is an incident (security plan Task 0.2): one is enough.
  {
    name: 'CanaryTouched',
    description: 'A canary player identity was looked up or read: treat as a data breach signal',
    metricName: 'CanaryTouched',
    period: 60,
    threshold: 0,
  },
  // Canary tags are listed but a function runs without CanaryKeySecret: detection is blind and
  // the decoy tenant's reads fail closed. Never normal: one is enough.
  {
    name: 'CanaryConfigUnusable',
    description:
      'Canary key tags are configured but CanaryKeySecret is missing: canaries are blind',
    metricName: 'CanaryConfigUnusable',
    period: 300,
    threshold: 0,
  },
  // ── Link and form signals (gaps G11). Each metric is emitted by its own module, not METRICS;
  // src/securityAlarms.test.ts checks the module really calls emitMetric with it. ──
  // A link kind's keyring secret is malformed: every link of that kind is opened against the
  // fallback, so a broken rotation shows here at once (link-keys.ts). Never normal.
  {
    name: 'LinkKeyringInvalid',
    description: 'A link keyring secret is malformed: links of that kind verify on the fallback',
    metricName: 'LinkKeyringInvalid',
    period: 300,
    threshold: 0,
  },
  // The stored legacy-link cutoff could not be read, so legacy links are treated as allowed
  // (link-legacy.ts). Never normal.
  {
    name: 'LinkLegacyConfigUnreadable',
    description: 'The legacy-link cutoff row could not be read: legacy links are not refused',
    metricName: 'LinkLegacyConfigUnreadable',
    period: 300,
    threshold: 0,
  },
  // A form with a Turnstile widget ran without the Turnstile keys, so bots are not checked
  // (turnstile.ts). Never normal once the keys are set.
  {
    name: 'TurnstileUnconfigured',
    description:
      'A public form ran without Turnstile keys: no bot check on signups or registration',
    metricName: 'TurnstileUnconfigured',
    period: 3600,
    threshold: 0,
  },
  // Old links still accepted while they drain. A few a day is expected until the stored cutoff;
  // a burst is someone replaying old links. Volume alarms, loose on purpose.
  {
    name: 'LinkTokenLegacyKeyVolume',
    description: 'Many legacy (unkeyed) report, squad or document links were opened in an hour',
    metricName: 'LinkTokenLegacyKey',
    period: 3600,
    threshold: 50,
  },
  {
    name: 'RegLinkWithoutExpiryVolume',
    description: 'Many registration links with no expiry were used in an hour',
    metricName: 'RegLinkWithoutExpiry',
    period: 3600,
    threshold: 50,
  },
  {
    name: 'SignupLinkWithoutExpiryVolume',
    description: 'Many club or official signup links with no expiry were used in an hour',
    metricName: 'SignupLinkWithoutExpiry',
    period: 3600,
    threshold: 10,
  },
];

/**
 * Handler 5xx at the gateway. The API's onError answers a thrown error with a 500 response, so
 * the Lambda's own `Errors` metric stays at 0; this counts what callers actually got.
 */
export const API_5XX_ALARM = {
  name: 'Api5xxSpike',
  description: 'API 5xx responses (handler errors) above the threshold in 5 minutes',
  metricName: '5xx',
  period: 300,
  threshold: 10,
} as const;
