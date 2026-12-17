/**
 * display-name.ts, shared by the API (400) and the correction dialog (inline): a self-typed name
 * is normalised, and refused when it could pose as an identity (an email, markup, brackets that
 * mimic "Name (email)", a link). Pure.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  DISPLAY_NAME_REFUSED,
  displayNameProblem,
  normalizeDisplayName,
} from '../src/display-name.js';

describe('displayNameProblem', () => {
  test('ordinary names pass', () => {
    for (const n of [
      'Thandi Mokoena',
      'A.B. de Villiers',
      "Sean O'Brien-Smith",
      'Jean-Luc',
      'J. Smith',
      'Zoë Ndlovu',
      // An initial before a dot is not a host.
      'T.Me Khumalo',
      'A.Co Pillay',
      'S.Za Naidoo',
    ])
      assert.equal(displayNameProblem(n), null, n);
  });

  test('an email, markup, brackets or a link is refused, with one clear message', () => {
    for (const n of [
      'ceo@club.org',
      'Thandi (ceo@club.org)',
      'Thandi (Chair)',
      '<script>',
      'x > y',
      'https://evil.example',
      'see ftp://x',
      'www.evil',
      'evil.com',
      'x.co.za',
      'EVIL.ORG',
      'Club.co.za admin',
    ])
      assert.equal(displayNameProblem(n), DISPLAY_NAME_REFUSED, n);
  });

  test('checked after normalising (what is stored and sent)', () => {
    assert.equal(
      displayNameProblem(normalizeDisplayName('  ceo\u0007@club.org ')),
      DISPLAY_NAME_REFUSED,
    );
  });
});
