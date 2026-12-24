/**
 * Custom CloudWatch metrics through the Embedded Metric Format (EMF): one JSON log line per data
 * point, which CloudWatch Logs turns into a metric with no API call and no extra IAM. The alarms
 * in `sst.config.ts` watch these (namespace {@link METRIC_NAMESPACE}, dimension `Stage`).
 *
 * Every metric is published twice: under `Stage` alone (what the alarms watch) and, when the
 * caller passes dimensions, under `Stage` plus those (for drilling in). Dimension values must be
 * low-cardinality labels (a route kind, a link kind), never an id, email or natural key.
 *
 * Fire-and-forget: emitting never throws and never awaits. Outside Lambda (tests, dev:local,
 * CLIs) the line is not printed unless a test installed a sink.
 */

export const METRIC_NAMESPACE = 'SmartClub';

/** The metric names the alarms use. Keep in step with `sst.config.ts`. */
export const METRICS = {
  /** A registration ran its cross-club identity lookup (public link, portal, bulk). */
  registrationLookup: 'RegistrationLookup',
  /** `POST /clubs/:id/clearances` was called (after sign-in, before validation). */
  clearanceRequest: 'ClearanceRequest',
  /** A registration or clearance lookup, a roster read or a roster parse touched a canary. */
  canaryTouched: 'CanaryTouched',
  /** The per-user limiter or a per-person daily cap refused a request (429). */
  userRateLimited: 'UserRateLimited',
  /** The per-user limiter could not write its counter and let the request through. */
  userRateLimitError: 'UserRateLimitError',
  /** The read-breadth meter saw a person read more players than their threshold allows. */
  readBreadthExceeded: 'ReadBreadthExceeded',
  /** The read-breadth meter could not read its config or write a counter (it failed open). */
  readBreadthError: 'ReadBreadthError',
  /**
   * Rows a chair roster parse checked against every club (`POST /clubs/:id/roster/parse`): the
   * value is the row count, so the alarm sums identities looked up, not requests.
   */
  rosterParseRows: 'RosterParseRows',
  /**
   * The canary config lists key tags but this function has no `CanaryKeySecret`, so no canary
   * can be matched (canary.ts). Emitted once per config load (at most every 5 minutes).
   */
  canaryConfigUnusable: 'CanaryConfigUnusable',
} as const;

type Sink = (line: string) => void;
let sink: Sink | null = null;

/** Capture EMF lines (tests only). Pass null to restore the default (stdout inside Lambda). */
export function setMetricSinkForTests(s: Sink | null): void {
  sink = s;
}

/** Emit one data point. Never throws. */
export function emitMetric(name: string, dims: Record<string, string> = {}, value = 1): void {
  try {
    const out = sink ?? (process.env.AWS_LAMBDA_FUNCTION_NAME ? console.log : null);
    if (!out) return;
    const keys = Object.keys(dims);
    const record = {
      _aws: {
        Timestamp: Date.now(),
        CloudWatchMetrics: [
          {
            Namespace: METRIC_NAMESPACE,
            Dimensions: keys.length ? [['Stage'], ['Stage', ...keys]] : [['Stage']],
            Metrics: [{ Name: name, Unit: 'Count' }],
          },
        ],
      },
      ...dims,
      Stage: process.env.STAGE ?? 'unknown',
      [name]: value,
    };
    out(JSON.stringify(record));
  } catch {
    /* metrics must never fail a request */
  }
}
