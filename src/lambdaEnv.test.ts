/**
 * The plain environment of every function in sst.config.ts. Lambda refuses a deploy whose
 * environment passes 4 KB, and anyone who can read a function's configuration reads its plain
 * env. So secrets that grow (the per-tenant sync keys, the pepper ring, the three link key sets)
 * reach the functions ONLY through the SST link (packages/api/src/env.ts `linkedSecret`), and
 * every other secret copied into an env block is a reviewed, fixed-size one. Lives under src/
 * because the SPA's vitest run is the one that collects infra tests.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VANITY, allowedOrigins, hostTenantMap, webOriginMap } from '../infra/tenants';

const cfg = readFileSync(new URL('../sst.config.ts', import.meta.url), 'utf8');

/** Each `environment: { … }` block: its line and its text. */
function envBlocks(): { line: number; body: string }[] {
  const out: { line: number; body: string }[] = [];
  for (const m of cfg.matchAll(/environment: \{/g)) {
    let depth = 1;
    let j = m.index! + m[0].length;
    while (depth && j < cfg.length) {
      if (cfg[j] === '{') depth++;
      else if (cfg[j] === '}') depth--;
      j++;
    }
    out.push({
      line: cfg.slice(0, m.index).split('\n').length,
      body: cfg.slice(m.index! + m[0].length, j - 1),
    });
  }
  return out;
}

/** Secrets that may be copied into a plain env, with the most bytes each value can hold. */
const FIXED_SIZE_SECRETS: Record<string, number> = {
  sentryAuthToken: 120,
  sentryDsnWeb: 120,
  sentryDsnApi: 120,
  turnstileSiteKey: 40,
  turnstileSecretKey: 40,
  canaryKeySecret: 64,
  candidateHandleSecret: 64,
  captainsReportLinkSecret: 64,
  medicoachSyncSecret: 64,
  medicoachSyncUrl: 120,
  fromEmail: 60,
  opsDigestCell: 16,
  whatsappAccessToken: 300,
  whatsappPhoneNumberId: 20,
};

/** Secrets that grow (per tenant, or per key in a rotation): link only, never a plain env. */
const LINK_ONLY_SECRETS = [
  'medicoachSyncKeys',
  'syncRefPepper',
  'captainsReportLinkKeys',
  'squadLinkKeys',
  'docRequestLinkKeys',
];

describe('Lambda plain environments', () => {
  const blocks = envBlocks();

  it('finds the function environments', () => {
    expect(blocks.length).toBeGreaterThanOrEqual(5);
  });

  it('never copy a growing secret into a plain env', () => {
    for (const { line, body } of blocks)
      for (const name of LINK_ONLY_SECRETS)
        expect(body, `sst.config.ts:${line} copies ${name}`).not.toMatch(
          new RegExp(`\\b${name}\\.value\\b`),
        );
  });

  it('copy only reviewed fixed-size secrets', () => {
    for (const { line, body } of blocks)
      for (const [, name] of body.matchAll(/\b(\w+)\.value\b/g))
        expect(
          name in FIXED_SIZE_SECRETS,
          `sst.config.ts:${line} copies ${name}: review its size, or read it through the link`,
        ).toBe(true);
  });

  it('the growing secrets are still linked to the API and the sync cron', () => {
    const route = cfg.slice(cfg.indexOf("api.route('$default'"));
    const routeLinks = route.slice(route.indexOf('link: ['), route.indexOf('],'));
    const cron = cfg.slice(cfg.indexOf("new sst.aws.Cron('MedicoachSyncPuller'"));
    const cronLinks = cron.slice(cron.indexOf('link: ['), cron.indexOf('],'));
    for (const name of LINK_ONLY_SECRETS) {
      expect(routeLinks, `API route links ${name}`).toMatch(new RegExp(`\\b${name}\\b`));
      expect(cronLinks, `sync cron links ${name}`).toMatch(new RegExp(`\\b${name}\\b`));
    }
  });

  it('every environment stays well under the 4 KB limit (estimated with prod values)', () => {
    // Value sizes: a reviewed secret at its maximum, the prod host maps as built today, a
    // literal at its length, and a generous size for each other kind of value. SST adds about
    // 120 bytes of its own (SST_KEY, SST_KEY_FILE, SST_RESOURCE_App).
    const known: Record<string, number> = {
      TENANT_HOST_MAP: JSON.stringify(hostTenantMap(VANITY)).length,
      WEB_ORIGIN_MAP: JSON.stringify(webOriginMap(VANITY)).length,
      ALLOWED_ORIGINS: allowedOrigins(VANITY).join(',').length,
    };
    const valueBytes = (key: string, expr: string): number => {
      if (key in known) return known[key];
      const secret = /\b(\w+)\.value\b/.exec(expr)?.[1];
      if (secret) return FIXED_SIZE_SECRETS[secret] ?? 4096;
      const literal = /^'([^']*)',?$/.exec(expr.trim());
      if (literal) return literal[1].length;
      if (/\?\s*'1'\s*:\s*''/.test(expr)) return 1;
      if (/process\.env\.\w+ \?\? ''/.test(expr)) return 8;
      if (/\$app\.stage/.test(expr)) return 16;
      if (/\.id,?$/.test(expr)) return 64;
      if (/\.arn,?$/.test(expr)) return 100;
      return 100; // names, URLs, hosts
    };
    for (const { line, body } of blocks) {
      let bytes = 120;
      for (const [, key, expr] of body.matchAll(/^\s*(\w+):\s*([^\n]+)/gm))
        bytes += key.length + valueBytes(key, expr);
      expect(bytes, `sst.config.ts:${line} environment, estimated bytes`).toBeLessThan(3584);
    }
  });
});
