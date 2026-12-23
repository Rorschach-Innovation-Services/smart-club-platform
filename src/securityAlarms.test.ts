/**
 * The security alarm settings in infra/alarms.ts (review of #40, items 2, 5 and 6). Lives under
 * src/ because the SPA's vitest run is the one that collects infra tests.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  API_5XX_ALARM,
  AlarmEmailMissingError,
  CUSTOM_METRIC_ALARMS,
  alarmEmailFor,
} from '../infra/alarms';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

/** The metric names the API emits: the values of METRICS in packages/api/src/metrics.ts. */
function emittedMetricNames(): Set<string> {
  const src = read('../packages/api/src/metrics.ts');
  const block = src.slice(src.indexOf('export const METRICS'), src.indexOf('} as const'));
  return new Set([...block.matchAll(/^\s+\w+: '(\w+)',/gm)].map((m) => m[1]));
}

describe('alarmEmailFor', () => {
  it('refuses a prod deploy without ALARM_EMAIL (it would delete the subscription)', () => {
    expect(() => alarmEmailFor('prod', {})).toThrow(AlarmEmailMissingError);
    expect(() => alarmEmailFor('prod', { ALARM_EMAIL: '   ' })).toThrow(/ALARM_EMAIL/);
  });

  it('returns the trimmed recipient when set', () => {
    expect(alarmEmailFor('prod', { ALARM_EMAIL: ' ops@example.test ' })).toBe('ops@example.test');
  });

  it('only warns on other stages', () => {
    const warn = vi.fn();
    expect(alarmEmailFor('testing', {}, warn)).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/no security alarm email/));
  });

  it('is what sst.config.ts uses, before the topic and its subscription', () => {
    const cfg = read('../sst.config.ts');
    const call = cfg.indexOf('alarmEmailFor($app.stage, process.env)');
    expect(call).toBeGreaterThan(0);
    expect(call).toBeLessThan(cfg.indexOf("new aws.sns.Topic('SecurityAlarms'"));
    expect(cfg).not.toMatch(/process\.env\.ALARM_EMAIL/);
  });
});

describe('custom metric alarms', () => {
  it('watch only metrics the API actually emits', () => {
    const emitted = emittedMetricNames();
    expect(emitted.size).toBeGreaterThan(0);
    for (const a of CUSTOM_METRIC_ALARMS) expect(emitted, a.name).toContain(a.metricName);
  });

  it('cover every metric the API emits, the roster parse included', () => {
    // The limiter and read-breadth metrics (security plan Task 2.2) are alarmed in sst.config.ts
    // through its securityMetricAlarm helper (>= threshold); every other metric through this list.
    const helperAlarmed = [
      ...read('../sst.config.ts').matchAll(/securityMetricAlarm\(\s*'\w+',\s*'(\w+)'/g),
    ].map((m) => m[1]);
    const watched = new Set([...CUSTOM_METRIC_ALARMS.map((a) => a.metricName), ...helperAlarmed]);
    for (const name of emittedMetricNames()) expect(watched, name).toContain(name);
    expect(CUSTOM_METRIC_ALARMS.find((a) => a.metricName === 'RosterParseRows')).toBeTruthy();
  });

  it('have unique resource names and fire on any canary touch', () => {
    const names = CUSTOM_METRIC_ALARMS.map((a) => a.name);
    expect(new Set(names).size).toBe(names.length);
    const canary = CUSTOM_METRIC_ALARMS.find((a) => a.metricName === 'CanaryTouched')!;
    expect(canary.threshold).toBe(0);
  });

  it('are all created by sst.config.ts', () => {
    expect(read('../sst.config.ts')).toMatch(/for \(const a of CUSTOM_METRIC_ALARMS\)/);
  });
});

describe('API 5xx alarm', () => {
  it('watches the gateway 5xx count, which handler 500s reach (Lambda Errors does not)', () => {
    expect(API_5XX_ALARM.metricName).toBe('5xx');
    const cfg = read('../sst.config.ts');
    const at = cfg.indexOf('new aws.cloudwatch.MetricAlarm(API_5XX_ALARM.name');
    expect(at).toBeGreaterThan(0);
    expect(cfg.slice(at, at + 400)).toMatch(/namespace: 'AWS\/ApiGateway'/);
  });
});
