/**
 * origins.ts on STAGE=prod (security plan Task 6.2): the broad CORS check drops localhost and
 * bare `*.cloudfront.net` origins, and keeps every host prod really serves the SPA from. The
 * off-prod behaviour is covered by origins.test.ts (each test file runs in its own process).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

process.env.STAGE = 'prod';
process.env.WILDCARD_ENABLED = '1';
process.env.WILDCARD_WEB_SUFFIX = '.club.medicoach.co.za';
process.env.ALLOWED_ORIGINS =
  'https://dolphinspipeline.medicoach.co.za,https://www.dolphinspipeline.medicoach.co.za';

const { originAllowed } = await import('../src/origins.js');

describe('originAllowed on prod', () => {
  test('accepts the enumerated vanity origins', () => {
    assert.equal(originAllowed('https://dolphinspipeline.medicoach.co.za'), true);
    assert.equal(originAllowed('https://www.dolphinspipeline.medicoach.co.za'), true);
  });
  test('accepts a single-label wildcard club origin', () => {
    assert.equal(originAllowed('https://demo.club.medicoach.co.za'), true);
  });
  test('rejects localhost, on any scheme or port', () => {
    assert.equal(originAllowed('http://localhost:5173'), false);
    assert.equal(originAllowed('http://localhost:3201'), false);
    assert.equal(originAllowed('https://localhost'), false);
  });
  test('rejects a bare *.cloudfront.net distribution', () => {
    assert.equal(originAllowed('https://d111abcdef8.cloudfront.net'), false);
  });
  test('still rejects a foreign host', () => {
    assert.equal(originAllowed('https://evil.example.com'), false);
  });
});
