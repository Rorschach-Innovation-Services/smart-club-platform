/**
 * infra/security-headers.ts (security plan Task 6.2, ADR 0029): the SPA's CSP and the API
 * Gateway's CORS config per stage. Pure helpers, so no SST is needed.
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CSP_ENFORCE,
  apiGatewayCors,
  cspHeaderName,
  inlineScriptHashes,
  sentryCspReportUri,
  spaApiOrigins,
  spaCsp,
} from '../infra/security-headers';
import { SHARED_API_HOST, VANITY } from '../infra/tenants';

const directive = (csp: string, name: string): string[] => {
  const part = csp.split('; ').find((p) => p.startsWith(`${name} `));
  return part ? part.split(' ').slice(1) : [];
};

describe('apiGatewayCors', () => {
  it('prod: https origins only, no x-dev-auth, no credentials', () => {
    const cors = apiGatewayCors(true);
    expect(cors.allowOrigins).toEqual(['https://*']);
    expect(cors.allowOrigins).not.toContain('*');
    expect(cors.allowHeaders).toEqual(['content-type', 'authorization', 'x-tenant']);
    expect(cors.allowCredentials).toBe(false);
  });
  it('other stages keep every origin and the offline identity header', () => {
    const cors = apiGatewayCors(false);
    expect(cors.allowOrigins).toEqual(['*']);
    expect(cors.allowHeaders).toContain('x-dev-auth');
  });
  it('allows every method the SPA sends', () => {
    expect(apiGatewayCors(true).allowMethods).toEqual(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
  });
});

describe('spaApiOrigins', () => {
  it('prod: each enabled vanity API host plus the shared wildcard host', () => {
    const origins = spaApiOrigins(
      true,
      VANITY.filter((v) => v.enabled).map((v) => v.apiHost),
      SHARED_API_HOST,
    );
    expect(origins).toContain('https://api.dolphinspipeline.medicoach.co.za');
    expect(origins).toContain(`https://${SHARED_API_HOST}`);
    expect(origins.every((o) => o.startsWith('https://'))).toBe(true);
  });
  it('skips vanity tenants that share the wildcard API host, without duplicates', () => {
    expect(spaApiOrigins(true, [undefined, SHARED_API_HOST], SHARED_API_HOST)).toEqual([
      `https://${SHARED_API_HOST}`,
    ]);
  });
  it('other stages: the raw execute-api host', () => {
    expect(spaApiOrigins(false, ['ignored'], SHARED_API_HOST)).toEqual([
      'https://*.execute-api.af-south-1.amazonaws.com',
    ]);
  });
});

describe('spaCsp', () => {
  const csp = spaCsp({
    apiOrigins: ['https://api.example.test'],
    inlineScriptHashes: ["'sha256-abc'"],
    reportUri: 'https://o1.ingest.de.sentry.io/api/2/security/?sentry_key=k',
    s3Buckets: ['smart-club-prod-uploadsbucket-abc', 'smart-club-prod-tutorialassets-def'],
  });
  const UPLOADS_HOST = 'https://smart-club-prod-uploadsbucket-abc.s3.af-south-1.amazonaws.com';
  const TUTORIALS_HOST = 'https://smart-club-prod-tutorialassets-def.s3.af-south-1.amazonaws.com';

  /** Does a CSP source list admit `url`? Host wildcards match one or more leading labels. */
  const admits = (sources: string[], url: string) => {
    const u = new URL(url);
    return sources.some((src) => {
      if (!/^https?:\/\//.test(src)) return false;
      const s = new URL(src.replace('*.', 'wildcard-label.'));
      if (s.protocol !== u.protocol) return false;
      return src.includes('://*.')
        ? u.hostname.endsWith(s.hostname.slice('wildcard-label'.length))
        : u.hostname === s.hostname;
    });
  };

  it('names every origin the SPA calls', () => {
    const connect = directive(csp, 'connect-src');
    expect(connect).toEqual(
      expect.arrayContaining([
        "'self'",
        'https://api.example.test',
        'https://cognito-idp.af-south-1.amazonaws.com',
        UPLOADS_HOST,
        TUTORIALS_HOST,
        'https://*.ingest.de.sentry.io',
        'https://challenges.cloudflare.com',
        'https://nominatim.openstreetmap.org',
      ]),
    );
    expect(directive(csp, 'script-src')).toEqual([
      "'self'",
      "'sha256-abc'",
      'https://challenges.cloudflare.com',
    ]);
    expect(directive(csp, 'frame-src')).toContain('https://challenges.cloudflare.com');
  });
  it('pins S3 to the two buckets: no region wildcard and no path-style host', () => {
    for (const name of ['img-src', 'media-src', 'connect-src', 'frame-src']) {
      const sources = directive(csp, name);
      expect(sources).toEqual(expect.arrayContaining([UPLOADS_HOST, TUTORIALS_HOST]));
      expect(
        sources.filter((src) => src.includes('amazonaws.com/') || src.includes('*.s3.')),
      ).toEqual([]);
      expect(sources).not.toContain('https://s3.af-south-1.amazonaws.com');
      // An attacker-owned bucket in the same region is not admitted.
      expect(admits(sources, 'https://attacker-bucket.s3.af-south-1.amazonaws.com/x')).toBe(false);
    }
    // The real presigned URL shapes are admitted.
    expect(
      admits(
        directive(csp, 'connect-src'),
        `${UPLOADS_HOST}/dolphins/c/reg-x-id.png?X-Amz-Signature=s`,
      ),
    ).toBe(true);
    expect(admits(directive(csp, 'media-src'), `${TUTORIALS_HOST}/tutorials/01.mp4`)).toBe(true);
  });

  it("admits the club page's map tiles, read from the source (the host is templated)", () => {
    const club = readFileSync('src/club.tsx', 'utf8');
    const templates = [...club.matchAll(/tileLayer\(\s*'([^']+)'/g)].map((m) => m[1]);
    expect(templates.length).toBeGreaterThan(0);
    for (const t of templates) {
      for (const sub of ['a', 'b', 'c']) {
        const url = t
          .replace('{s}', sub)
          .replace('{z}', '1')
          .replace('{x}', '2')
          .replace('{y}', '3');
        expect(admits(directive(csp, 'img-src'), url), url).toBe(true);
      }
    }
  });

  it('never allows inline or eval script, plugins or a foreign base', () => {
    const script = directive(csp, 'script-src');
    expect(script).not.toContain("'unsafe-inline'");
    expect(script).not.toContain("'unsafe-eval'");
    expect(directive(csp, 'object-src')).toEqual(["'none'"]);
    expect(directive(csp, 'base-uri')).toEqual(["'self'"]);
    expect(directive(csp, 'frame-ancestors')).toEqual(["'self'"]);
  });
  it('reports to Sentry when a report URI is given, and omits report-uri otherwise', () => {
    expect(directive(csp, 'report-uri')).toEqual([
      'https://o1.ingest.de.sentry.io/api/2/security/?sentry_key=k',
    ]);
    const bare = spaCsp({ apiOrigins: [], inlineScriptHashes: [], s3Buckets: [] });
    expect(bare).not.toContain('report-uri');
  });
});

describe('cspHeaderName', () => {
  it('ships report-only until CSP_ENFORCE is flipped', () => {
    expect(CSP_ENFORCE).toBe(false);
    expect(cspHeaderName()).toBe('Content-Security-Policy-Report-Only');
    expect(cspHeaderName(true)).toBe('Content-Security-Policy');
  });
});

describe('inlineScriptHashes', () => {
  it("hashes index.html's one inline script and skips the module entry", () => {
    const html = readFileSync('index.html', 'utf8');
    const hashes = inlineScriptHashes(html);
    expect(hashes).toHaveLength(1);
    const body = /<script>([\s\S]*?)<\/script>/.exec(html)![1];
    const expected = createHash('sha256').update(body, 'utf8').digest('base64');
    expect(hashes[0]).toBe(`'sha256-${expected}'`);
  });
  it('ignores empty and src= scripts', () => {
    expect(inlineScriptHashes('<script src="/a.js"></script><script> </script>')).toEqual([]);
  });
});

describe('sentryCspReportUri', () => {
  it('builds the security endpoint from a DSN', () => {
    expect(sentryCspReportUri('https://abc123@o456.ingest.de.sentry.io/789')).toBe(
      'https://o456.ingest.de.sentry.io/api/789/security/?sentry_key=abc123',
    );
  });
  it('returns empty for no DSN or a malformed one', () => {
    expect(sentryCspReportUri('')).toBe('');
    expect(sentryCspReportUri('not a dsn')).toBe('');
    expect(sentryCspReportUri('https://o456.ingest.de.sentry.io/789')).toBe('');
    expect(sentryCspReportUri('http://k@o456.ingest.de.sentry.io/789')).toBe('');
  });
});
