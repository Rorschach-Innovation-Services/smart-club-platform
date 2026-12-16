/**
 * The e2e harness (src/local-harness.ts) can only switch on in the offline stack: the
 * notification capture, the results-posts clock, the template-status override, the results-posts
 * confirmation wait and notice sender all refuse a deployed stage or a Lambda,
 * NOTIFY_CAPTURE_FILE alone does nothing, and the only code that calls the setters is
 * local/server.ts and its `/__e2e/` routes (outside the Hono app).
 */
import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  localHarnessRefusal,
  notifyCaptureFile,
  resultPostsConfirmWaitOverride,
  resultPostsNoticeSenderOverride,
  resultPostsNow,
  setNotifyCapture,
  setResultPostsClock,
  setResultPostsConfirmWaitMs,
  setResultPostsNoticeSender,
  setTemplateStatusOverride,
  templateStatusOverride,
} from '../src/local-harness.js';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const LOCAL = { STAGE: 'local', LOCAL_AUTH: '1' } as NodeJS.ProcessEnv;
const DEPLOYED: Array<[string, NodeJS.ProcessEnv]> = [
  ['the dev stage', { STAGE: 'dev' }],
  ['the prod stage', { STAGE: 'prod' }],
  ['a local STAGE without the dev auth', { STAGE: 'local' }],
  ['a Lambda, even one claiming STAGE=local', { ...LOCAL, AWS_LAMBDA_FUNCTION_NAME: 'Api' }],
  ['an empty environment', {}],
];

const dir = mkdtempSync(path.join(os.tmpdir(), 'local-harness-'));
after(() => {
  setNotifyCapture(null);
  setResultPostsClock(null);
  setTemplateStatusOverride('result_posts_changed_v1', null);
  setResultPostsConfirmWaitMs(null);
  setResultPostsNoticeSender(null);
});

describe('outside the local stack nothing switches on', () => {
  for (const [what, env] of DEPLOYED)
    test(`${what}: every setter refuses`, () => {
      assert.ok(localHarnessRefusal(env));
      assert.throws(() => setNotifyCapture(path.join(dir, 'x.jsonl'), env), /only available/);
      assert.throws(() => setResultPostsClock('2026-10-19T19:00:00Z', env), /only available/);
      assert.throws(
        () => setTemplateStatusOverride('result_posts_changed_v1', 'registered', env),
        /only available/,
      );
      assert.throws(() => setResultPostsConfirmWaitMs(0, env), /only available/);
      assert.throws(() => setResultPostsNoticeSender(async () => [], env), /only available/);
      assert.equal(notifyCaptureFile(), null);
      assert.equal(templateStatusOverride('result_posts_changed_v1'), undefined);
      assert.equal(resultPostsConfirmWaitOverride(), null);
      assert.equal(resultPostsNoticeSenderOverride(), null);
    });

  test('NOTIFY_CAPTURE_FILE in the environment alone captures nothing (server.ts must wire it)', async () => {
    const file = path.join(dir, 'env-only.jsonl');
    writeFileSync(file, '');
    process.env.NOTIFY_CAPTURE_FILE = file;
    try {
      const { sendResultPostsChangedEmail } = await import('../src/notify/email.js');
      const { messageId } = await sendResultPostsChangedEmail({
        to: 'admin@dolphins.local',
        recipientName: 'there',
        orgName: 'Dolphins',
        weekendText: 'Sat 17 – Sun 18 Oct',
        count: 1,
        lines: ['Delta v Chatsworth United: score 67/1 → 68/1'],
        from: '2026-10-17',
      });
      assert.match(messageId, /^dry-run-/);
      assert.equal(readFileSync(file, 'utf8'), '');
    } finally {
      delete process.env.NOTIFY_CAPTURE_FILE;
    }
  });
});

describe('on the local stack', () => {
  test('captured sends are written as JSON lines instead of going out', async () => {
    const file = path.join(dir, 'capture.jsonl');
    writeFileSync(file, '');
    setNotifyCapture(file, LOCAL);
    try {
      const { sendResultPostsChangedEmail } = await import('../src/notify/email.js');
      const { messageId } = await sendResultPostsChangedEmail({
        to: 'admin@dolphins.local',
        recipientName: 'there',
        orgName: 'Dolphins',
        weekendText: 'Sat 17 – Sun 18 Oct',
        count: 1,
        lines: ['Delta v Chatsworth United: score 67/1 → 68/1'],
        link: 'https://dolphins.example/admin/result_posts?from=2026-10-17',
        from: '2026-10-17',
      });
      assert.match(messageId, /^captured-/);
      const lines = readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      assert.equal(lines.length, 1);
      assert.equal(lines[0].channel, 'email');
      assert.equal(lines[0].to, 'admin@dolphins.local');
      assert.match(lines[0].text, /score 67\/1 → 68\/1/);
    } finally {
      setNotifyCapture(null);
    }
  });

  test('the clock and the template status can be pinned and released', () => {
    setResultPostsClock('2026-10-19T19:00:00.000Z', LOCAL);
    assert.equal(resultPostsNow().toISOString(), '2026-10-19T19:00:00.000Z');
    setResultPostsClock(null);
    assert.ok(Math.abs(resultPostsNow().getTime() - Date.now()) < 5_000);
    setTemplateStatusOverride('result_posts_changed_v1', 'registered', LOCAL);
    assert.equal(templateStatusOverride('result_posts_changed_v1'), 'registered');
    setTemplateStatusOverride('result_posts_changed_v1', null);
    assert.equal(templateStatusOverride('result_posts_changed_v1'), undefined);
  });

  test('the confirmation wait and the notice sender can be overridden and released', async () => {
    const { resultPostsConfirmWaitMs, RESULT_POSTS_CONFIRM_WAIT_MS } =
      await import('../src/result-posts-watch.js');
    setResultPostsConfirmWaitMs(0, LOCAL);
    assert.equal(resultPostsConfirmWaitMs(), 0);
    assert.throws(() => setResultPostsConfirmWaitMs(-1, LOCAL), /not a wait/);
    setResultPostsConfirmWaitMs(null);
    assert.equal(resultPostsConfirmWaitMs(), RESULT_POSTS_CONFIRM_WAIT_MS);
    const sender = async () => [];
    setResultPostsNoticeSender(sender, LOCAL);
    assert.equal(resultPostsNoticeSenderOverride(), sender);
    setResultPostsNoticeSender(null);
    assert.equal(resultPostsNoticeSenderOverride(), null);
  });
});

test('only local/server.ts and its /__e2e/ routes call the setters', () => {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = path.join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.ts$/.test(name)) files.push(p);
    }
  };
  walk(SRC);
  const callers = files
    .filter((f) =>
      /\b(setNotifyCapture|setResultPostsClock|setTemplateStatusOverride|setResultPostsConfirmWaitMs|setResultPostsNoticeSender)\s*\(/.test(
        readFileSync(f, 'utf8'),
      ),
    )
    .map((f) => path.relative(SRC, f))
    .sort();
  assert.deepEqual(callers, ['local-harness.ts', 'local/e2e-hooks.ts', 'local/server.ts']);
});
