/**
 * Text helpers for the Dolphins Pipeline template: dates, season, group tags, short team
 * names and NRR, all formatted the way the KZN Coastal posts (kzn-weekly-results) print them.
 * Dates are formatted by hand, not via Intl, so the PNGs don't depend on the browser locale.
 */
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function parts(iso: string) {
  const [y, m, d] = iso.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return { y, m, d, dow };
}

/** "18 October 2026" */
export function longDate(iso: string): string {
  const { y, m, d } = parts(iso);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

/** "Sunday 18 October 2026" */
export function dayDate(iso: string): string {
  return `${DAYS[parts(iso).dow]} ${longDate(iso)}`;
}

/** "Sat 17 – Sun 18 October 2026"; "Sat 31 Oct – Sun 1 Nov 2026"; one day ⇒ `dayDate`. */
export function dateRange(from: string, to: string): string {
  if (from === to) return dayDate(from);
  const a = parts(from);
  const b = parts(to);
  const day = (p: { dow: number }) => DAYS[p.dow].slice(0, 3);
  if (a.y === b.y && a.m === b.m)
    return `${day(a)} ${a.d} – ${day(b)} ${b.d} ${MONTHS[b.m - 1]} ${b.y}`;
  const mon = (p: { m: number }) => MONTHS[p.m - 1].slice(0, 3);
  if (a.y === b.y) return `${day(a)} ${a.d} ${mon(a)} – ${day(b)} ${b.d} ${mon(b)} ${b.y}`;
  return `${day(a)} ${a.d} ${mon(a)} ${a.y} – ${day(b)} ${b.d} ${mon(b)} ${b.y}`;
}

/** The dates the cards were played on, as one label (falls back to the weekend). */
export function cardsDateLabel(dates: Array<string | null>, from: string, to: string): string {
  const ds = [...new Set(dates.filter((d): d is string => !!d))].sort();
  if (!ds.length) return dateRange(from, to);
  return dateRange(ds[0], ds[ds.length - 1]);
}

/** South African cricket season: July onwards belongs to the season starting that year. */
export function seasonOf(iso: string): string {
  const { y, m } = parts(iso);
  const start = m >= 7 ? y : y - 1;
  return `${start}/${String((start + 1) % 100).padStart(2, '0')}`;
}

/** "Group 1" → "G1", "Division 2" → "D2", "Premier Women" → "PW". */
export function groupTag(label: string): string {
  const num = /^\s*([A-Za-z])[A-Za-z]*\s+(\d+)\s*$/.exec(label);
  if (num) return `${num[1].toUpperCase()}${num[2]}`;
  const initials = label
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('');
  return initials || label.slice(0, 3);
}

const SPONSOR_PREFIX = /^hollywoodbets\s+/i;

/** "Hollywoodbets Chatsworth Sporting" → "Chatsworth Sporting"; other names unchanged. */
export function withoutSponsor(name: string): string {
  return name.replace(SPONSOR_PREFIX, '') || name;
}

/**
 * A name short enough for the "X won by" panel: the team's short name when it has one,
 * else "Hillary/Malvern" → "H/Malvern", "Meadowridge Sporting A" → "Meadowridge A".
 * The panel also ellipsizes, so this only has to be sensible, not exact.
 */
export function shortTeamName(name: string, shortName?: string | null, max = 14): string {
  if (shortName) return shortName;
  if (name.length <= max) return name;
  // The sponsor goes first, so "Hollywoodbets DHSOB/Old Boys" doesn't become "H/Old Boys".
  const bare = withoutSponsor(name);
  if (bare.length <= max) return bare;
  if (bare.includes('/')) {
    const [first, ...rest] = bare.split('/');
    return `${first.trim()[0]}/${rest.join('/').trim()}`;
  }
  const words = bare.split(/\s+/).filter(Boolean);
  const last = words[words.length - 1];
  if (words.length > 1 && last.length <= 2) return `${words[0]} ${last}`;
  const two = words.slice(0, 2).join(' ');
  return two.length <= max + 4 ? two : words[0];
}

/** "+4.430", "−1.163" (a real minus sign); null ⇒ null. */
export function formatNrr(nrr: number | null): string | null {
  if (nrr === null || nrr === undefined || !Number.isFinite(nrr)) return null;
  const s = Math.abs(nrr).toFixed(3);
  if (Number(s) === 0) return '0.000';
  return `${nrr < 0 ? '−' : '+'}${s}`;
}

/** "24 pts · W5 L0", plus " T1" / " NR1" when there are any. */
export function leaderLine(l: {
  points: number;
  won: number;
  lost: number;
  tied: number;
  noResult: number;
}): string {
  let s = `${l.points} pt${l.points === 1 ? '' : 's'} · W${l.won} L${l.lost}`;
  if (l.tied) s += ` T${l.tied}`;
  if (l.noResult) s += ` NR${l.noResult}`;
  return s;
}
