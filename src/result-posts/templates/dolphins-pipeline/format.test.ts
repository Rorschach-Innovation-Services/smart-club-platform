import { describe, it, expect } from 'vitest';
import { dateRange, formatNrr, groupTag, seasonOf, shortTeamName } from './format';

describe('shortTeamName', () => {
  it('uses the team’s short name when it has one', () => {
    expect(shortTeamName('Hollywoodbets Chatsworth Sporting', 'Chatsworth')).toBe('Chatsworth');
  });

  it('leaves a name that already fits', () => {
    expect(shortTeamName('UKZN')).toBe('UKZN');
    expect(shortTeamName('Umzinto')).toBe('Umzinto');
  });

  it('shortens the part before a slash', () => {
    expect(shortTeamName('Hillary/Malvern')).toBe('H/Malvern');
  });

  it('drops the sponsor before looking for a slash', () => {
    // Before, the sponsor's initial was taken: "H/Old Boys".
    expect(shortTeamName('Hollywoodbets Rhythm DHSOB/Old Boys')).toBe('R/Old Boys');
    expect(shortTeamName('Hollywoodbets DHSOB/Old Boys')).toBe('DHSOB/Old Boys');
    expect(shortTeamName('Hollywoodbets Umzinto')).toBe('Umzinto');
  });

  it('keeps a team letter, else the first words', () => {
    expect(shortTeamName('Meadowridge Sporting A')).toBe('Meadowridge A');
    expect(shortTeamName('Hollywoodbets Chatsworth Sporting')).toBe('Chatsworth');
    expect(shortTeamName('Rhythm DHSOB Cricket Club')).toBe('Rhythm DHSOB');
  });
});

describe('groupTag', () => {
  it('letter and number for "Word N"; initials otherwise', () => {
    expect(groupTag('Group 1')).toBe('G1');
    expect(groupTag('Division 2')).toBe('D2');
    expect(groupTag('Premier Women')).toBe('PW');
    expect(groupTag('Union friendlies')).toBe('UF');
    expect(groupTag('---')).toBe('---');
  });
});

describe('formatNrr', () => {
  it('signs, three decimals, a real minus sign; null for nothing to show', () => {
    expect(formatNrr(4.43)).toBe('+4.430');
    expect(formatNrr(-1.1634)).toBe('−1.163');
    expect(formatNrr(0)).toBe('0.000');
    expect(formatNrr(-0.0001)).toBe('0.000');
    expect(formatNrr(null)).toBeNull();
    expect(formatNrr(Number.NaN)).toBeNull();
    expect(formatNrr(Infinity)).toBeNull();
  });
});

describe('seasonOf', () => {
  it('July onwards starts a season', () => {
    expect(seasonOf('2026-10-17')).toBe('2026/27');
    expect(seasonOf('2026-07-01')).toBe('2026/27');
    expect(seasonOf('2027-06-30')).toBe('2026/27');
    expect(seasonOf('2099-08-01')).toBe('2099/00');
  });
});

describe('dateRange', () => {
  it('one day, same month, across months, across years', () => {
    expect(dateRange('2026-10-18', '2026-10-18')).toBe('Sunday 18 October 2026');
    expect(dateRange('2026-10-17', '2026-10-18')).toBe('Sat 17 – Sun 18 October 2026');
    expect(dateRange('2026-10-31', '2026-11-01')).toBe('Sat 31 Oct – Sun 1 Nov 2026');
    expect(dateRange('2026-12-31', '2027-01-01')).toBe('Thu 31 Dec 2026 – Fri 1 Jan 2027');
  });
});
