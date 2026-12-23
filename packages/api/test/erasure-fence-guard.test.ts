/**
 * The erasure fence guard covers every writer (repo.ts "The erasure fence guard"): a function
 * in repo.ts that WRITES a tenant's CONFIG row (tenantConfigKey) or a USER# META record
 * (userKey) must call assertTenantsNotFenced / guardMembershipWrite, or carry a `// fence:`
 * comment saying why it needs no guard (a removal, a non-membership field…). A new writer that
 * does neither fails here, so a grant can never slip past an erasure unnoticed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/repo.ts', import.meta.url), 'utf8');

/** Top-level function bodies of repo.ts, by name (a body runs to the next top-level `}`). */
function functions(): Array<{ name: string; body: string }> {
  const out: Array<{ name: string; body: string }> = [];
  const re = /^(?:export )?(?:async )?function (\w+)[\s\S]*?^\}/gm;
  for (let m = re.exec(src); m; m = re.exec(src)) out.push({ name: m[1], body: m[0] });
  return out;
}

const WRITE = /new (PutCommand|UpdateCommand|TransactWriteCommand)\(|TransactItems:/;
const TOUCHES = /tenantConfigKey\(|userKey\(/;
const GUARDED =
  /assertTenantsNotFenced\(|guardMembershipWrite\(|fenceConditionCheck\(|\/\/ fence: /;

test('every CONFIG / USER# META writer in repo.ts goes through the fence guard or says why not', () => {
  const writers = functions().filter((f) => WRITE.test(f.body) && TOUCHES.test(f.body));
  // Sanity: the scan finds the writers it must (if this drops, the regex broke, not the code).
  for (const name of [
    'putTenantConfig',
    'createTenantConfig',
    'putUser',
    'writeUserWithAdminDelta',
  ])
    assert.ok(
      writers.some((w) => w.name === name),
      `the scan no longer sees ${name}`,
    );
  const unguarded = writers.filter((f) => !GUARDED.test(f.body)).map((f) => f.name);
  assert.deepEqual(unguarded, [], `writers with no fence guard: ${unguarded.join(', ')}`);
});

test('every adminCount update is attribute_exists(pk), so it never re-creates a CONFIG row', () => {
  const bad = functions().flatMap((f) =>
    [...f.body.matchAll(/UpdateExpression: '(?:ADD|SET) adminCount[^']*'/g)]
      // The condition belongs to the same object literal: read up to its closing brace.
      .filter((m) => {
        const rest = f.body.slice(m.index! + m[0].length);
        const literal = rest.slice(0, rest.indexOf('}'));
        return !/ConditionExpression:[^\n]*attribute_exists\(pk\)/.test(literal);
      })
      .map(() => f.name),
  );
  assert.deepEqual(bad, [], `adminCount updates without attribute_exists(pk): ${bad.join(', ')}`);
});
