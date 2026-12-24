/**
 * erase-tenant deletes a member's login STRICTLY (cognito-users.ts eraseCognitoLogin): a login
 * already gone is success, any other Cognito error is thrown so the erasure stops with its fence
 * up and a re-run retries. The best-effort adminDeleteCognitoUser other callers use still only
 * logs. A fake client stands in for Cognito (the AWS boundary).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';

delete process.env.LOCAL_AUTH;

const { eraseCognitoLogin, adminDeleteCognitoUser } = await import('../src/cognito-users.js');

const failing = (name: string) => {
  const calls: unknown[] = [];
  const client = {
    send: async (cmd: unknown) => {
      calls.push(cmd);
      throw Object.assign(new Error(name), { name });
    },
  } as unknown as CognitoIdentityProviderClient;
  return { client, calls };
};

test('a login that is already gone counts as deleted', async () => {
  const { client, calls } = failing('UserNotFoundException');
  await eraseCognitoLogin(client, 'pool', 'Gone@Example.test');
  assert.equal(calls.length, 1);
  assert.equal((calls[0] as { input: { Username: string } }).input.Username, 'gone@example.test');
});

test('any other Cognito error is thrown, so the erasure keeps its fence up', async () => {
  for (const name of [
    'InternalErrorException',
    'TooManyRequestsException',
    'NotAuthorizedException',
  ])
    await assert.rejects(eraseCognitoLogin(failing(name).client, 'pool', 'a@b.test'), { name });
});

test('the best-effort delete other callers use still only logs', async () => {
  await adminDeleteCognitoUser(failing('InternalErrorException').client, 'pool', 'a@b.test');
});
