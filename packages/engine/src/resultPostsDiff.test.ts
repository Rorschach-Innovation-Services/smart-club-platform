import { describe, it, expect } from 'vitest';
import { buildWeekendPosts, type PostsResultInput, type WeekendPostsInput } from './resultPosts';
import {
  diffPosts,
  EMPTY_POSTS_DIFF_SIGNATURE,
  fingerprintPosts,
  isPostsFingerprint,
  POSTS_FINGERPRINT_LIMITS,
  type PostsFingerprint,
} from './resultPostsDiff';
import {
  CONFIRMATIONS,
  KZN_WEEKEND,
  PREM_G1,
  RESULTS,
  SCORECARDS,
} from './__fixtures__/kzn-17-18-oct-2026';

const base = buildWeekendPosts(KZN_WEEKEND);
const fp = fingerprintPosts(base);

/** The KZN weekend with one result replaced (matched on series + fixture). */
const withResult = (seriesId: string, fixtureId: string, over: Partial<PostsResultInput>) => ({
  ...KZN_WEEKEND,
  results: RESULTS.map((r) =>
    r.seriesId === seriesId && r.fixtureId === fixtureId ? { ...r, ...over } : r,
  ),
});
const diffAgainst = (input: WeekendPostsInput) => diffPosts(fp, buildWeekendPosts(input));
const lines = (d: ReturnType<typeof diffPosts>) => d.changes.map((c) => c.text);

describe('fingerprintPosts', () => {
  it('is deterministic and passes its own guard', () => {
    expect(fingerprintPosts(buildWeekendPosts(KZN_WEEKEND))).toEqual(fp);
    expect(isPostsFingerprint(fp)).toBe(true);
    expect(isPostsFingerprint(JSON.parse(JSON.stringify(fp)))).toBe(true);
  });

  it('keeps scores and margins in plain text but never stores a player name', () => {
    const card = fp.cards['s-prem-g1:f10'];
    expect(card.label).toBe('Hillary/Malvern v Umzinto');
    expect(card.sides.map((s) => s.score)).toEqual(['194/4', '131']);
    expect(card.margin).toBe('63 runs');
    expect(card.confirmed).toBe(true);
    expect(card.sides[0].bat).toMatch(/^[0-9a-f]{28}$/);
    const json = JSON.stringify(fp);
    for (const player of ['Arlo Testwell', 'Jasper Mockford', 'Mika Nobody', 'Xan Fauxman'])
      expect(json).not.toContain(player);
  });
});

describe('diffPosts', () => {
  it('no change ⇒ an empty diff with the stable empty signature (even with a later "now")', () => {
    const d = diffAgainst({ ...KZN_WEEKEND, now: '2026-10-21T09:00:00.000Z' });
    expect(d).toEqual({ changes: [], affectedSlides: [], signature: EMPTY_POSTS_DIFF_SIGNATURE });
  });

  it('format and category add no spurious changes: identical data diffs empty', () => {
    const configured: WeekendPostsInput = {
      ...KZN_WEEKEND,
      leagues: KZN_WEEKEND.leagues!.map((l) => ({
        ...l,
        category: l.key === 'premier-women' ? ('women' as const) : ('men' as const),
      })),
    };
    const first = buildWeekendPosts(configured);
    expect(first.slides.map((s) => s.id)).toEqual(base.slides.map((s) => s.id));
    // Matches the label-inferred categories, so even the old fingerprint sees no change.
    expect(diffPosts(fp, first).changes).toEqual([]);
    expect(diffPosts(fingerprintPosts(first), buildWeekendPosts(configured)).changes).toEqual([]);
  });

  it('a score change names the card and the old and new score, on its results slide', () => {
    const d = diffAgainst(withResult('s-prem-g1', 'f12', { awayScore: '68/1 (5.2)' }));
    expect(lines(d)).toContain('Chatsworth United v Delta: score 67/1 → 68/1');
    const score = d.changes.find((c) => c.kind === 'score')!;
    expect(score.slideIds).toContain('results:premier:group-1:1');
    expect(d.affectedSlides).toContain('results:premier:group-1:1');
    // Only the results slide, the log (NRR) and slides derived from them can be affected.
    expect(d.affectedSlides).not.toContain('results:premier:group-2:1');
  });

  it('a BAT change is detected from hashes and named from the CURRENT data', () => {
    const scorecards = SCORECARDS.map((c) =>
      c.seriesId === 's-prem-g1' && c.fixtureId === 'f11'
        ? {
            ...c,
            innings: c.innings!.map((inn, i) =>
              i === 0
                ? {
                    ...inn,
                    batters: inn.batters.map((b) =>
                      b.name === 'Mika Nobody' ? { ...b, runs: 52, ballsFaced: 33 } : b,
                    ),
                  }
                : inn,
            ),
          }
        : c,
    );
    const d = diffAgainst({ ...KZN_WEEKEND, scorecards });
    expect(lines(d)).toContain('UKZN v African Warriors: top batter changed (now Mika Nobody 52*)');
    const bat = d.changes.find((c) => c.kind === 'top-batter')!;
    expect(bat.slideIds).toContain('results:premier:group-1:1');
    // The stored form (what the API persists) never names the player.
    expect(bat.stored).toBe('UKZN v African Warriors: top batter changed');
    for (const c of d.changes) expect(c.stored).not.toContain('Mika Nobody');
  });

  it('a BOWL change is reported as best bowling', () => {
    const scorecards = SCORECARDS.map((c) =>
      c.seriesId === 's-prem-g2' && c.fixtureId === 'f3'
        ? {
            ...c,
            innings: c.innings!.map((inn, i) =>
              i === 1
                ? { ...inn, bowlers: inn.bowlers.map((b) => ({ ...b, runsConceded: 9 })) }
                : inn,
            ),
          }
        : c,
    );
    const d = diffAgainst({ ...KZN_WEEKEND, scorecards });
    expect(d.changes.filter((c) => c.kind === 'best-bowler').map((c) => c.text)).toEqual([
      'Hollywoodbets Chatsworth Sporting v Rhythm DHSOB: best bowling changed (now Xan Fauxman 6/9)',
    ]);
    expect(d.changes.filter((c) => c.kind === 'best-bowler').map((c) => c.stored)).toEqual([
      'Hollywoodbets Chatsworth Sporting v Rhythm DHSOB: best bowling changed',
    ]);
  });

  it('a line that names no player is stored as it reads', () => {
    const d = diffAgainst(withResult('s-prem-g1', 'f12', { awayScore: '68/1 (5.2)' }));
    for (const c of d.changes) expect(c.stored).toBe(c.text);
  });

  it('a new confirmation reads "Result now confirmed by the office"', () => {
    const d = diffAgainst({
      ...KZN_WEEKEND,
      confirmations: [
        ...CONFIRMATIONS,
        {
          seriesId: 's-prem-g1',
          fixtureId: 'f12',
          recordedAt: '2026-10-18T17:00:00.000Z',
          confirmedAt: '2026-10-19T09:00:00.000Z',
        },
      ],
    });
    expect(lines(d)).toEqual(['Chatsworth United v Delta: result now confirmed by the office']);
    // A confirmation is not drawn on any slide: no slide reads as changed.
    expect(d.changes[0].slideIds).toEqual([]);
    expect(d.affectedSlides).toEqual([]);
  });

  it('a withdrawn confirmation is a line of its own that changes no slide', () => {
    const d = diffAgainst({
      ...KZN_WEEKEND,
      confirmations: CONFIRMATIONS.filter(
        (c) => !(c.seriesId === 's-prem-g1' && c.fixtureId === 'f10'),
      ),
    });
    expect(lines(d)).toEqual(['Hillary/Malvern v Umzinto: no longer confirmed by the office']);
    expect(d.changes[0].kind).toBe('unconfirmed');
    expect(d.affectedSlides).toEqual([]);
  });

  it('a log reorder reads "positions changed" on the log slide', () => {
    // Chatsworth United now beat Delta: 6 points lifts them above African Warriors (5).
    const d = diffAgainst(
      withResult('s-prem-g1', 'f12', {
        homeScore: '164/7 (20)',
        awayScore: '67/10 (12)',
        winner: 'home',
        summary: 'Chatsworth United won by 97 runs',
      }),
    );
    expect(lines(d)).toContain('Premier League Group 1 log: positions changed');
    expect(lines(d)).toContain(
      'Chatsworth United v Delta: result changed (now Chatsworth United won by 97 runs)',
    );
    const log = d.changes.find((c) => c.kind === 'log-positions')!;
    expect(log.slideIds.every((id) => id.startsWith('logs:premier:'))).toBe(true);
    expect(d.affectedSlides).toEqual(expect.arrayContaining(log.slideIds));
  });

  it('abandoned, result added and result removed', () => {
    const abandoned = diffAgainst(
      withResult('s-prem-w', 'f2', {
        homeScore: null,
        awayScore: null,
        winner: 'none',
        method: 'abandoned',
        noResult: true,
      }),
    );
    expect(lines(abandoned)).toContain('Chatsworth Sporting v Rhythm DHSOB: match now abandoned');

    // Downloaded before Delta's chase was in; now it is.
    const before = fingerprintPosts(
      buildWeekendPosts({
        ...KZN_WEEKEND,
        results: RESULTS.filter((r) => !(r.seriesId === 's-prem-g1' && r.fixtureId === 'f12')),
      }),
    );
    const added = diffPosts(before, base);
    expect(lines(added).some((l) => /: result now in \(Delta won by 9 wickets\)$/.test(l))).toBe(
      true,
    );

    // The fixture leaves the weekend (moved to another date).
    const moved = diffAgainst({
      ...KZN_WEEKEND,
      series: KZN_WEEKEND.series.map((s) =>
        s.id === PREM_G1.id
          ? {
              ...s,
              fixtures: s.fixtures.map((f) =>
                (f as { id: string }).id === 'f12' ? { ...(f as object), date: '2026-10-25' } : f,
              ),
            }
          : s,
      ),
    });
    expect(lines(moved)).toContain('Chatsworth United v Delta: no longer in the posts');
  });

  // A no-result's scores decide nothing (no winner, no points, no NRR): medicoach sending them
  // later, on a no-result already downloaded, must not tell everyone the posts changed. Slide
  // hashes stay exactly what they always were (`h`); the quiet hash `q` is what tolerates it.
  describe('quiet cards (no result / abandoned) and their scores', () => {
    const abandoned = {
      homeScore: null,
      awayScore: null,
      winner: 'none',
      method: 'abandoned',
      noResult: true,
    } as const;
    /** A fingerprint as stored before `q` existed. */
    const legacy = (f: PostsFingerprint): PostsFingerprint => ({
      ...f,
      slides: Object.fromEntries(Object.entries(f.slides).map(([id, { h, t }]) => [id, { h, t }])),
    });
    const posts = (over: Partial<PostsResultInput>) =>
      buildWeekendPosts(withResult('s-prem-w', 'f2', over));

    it('a legacy fingerprint of a SCORED abandoned tie, content unchanged: no change', () => {
      // Medicoach sends an abandoned tie with its real scores, noResult false.
      const tie = {
        homeScore: '88/3 (12)',
        awayScore: '88/6 (14)',
        winner: 'tie',
        method: 'abandoned',
        noResult: false,
      } as const;
      const fp1 = legacy(fingerprintPosts(posts(tie)));
      expect(isPostsFingerprint(fp1)).toBe(true);
      const d = diffPosts(fp1, posts(tie));
      expect(d.changes).toEqual([]);
      expect(d.affectedSlides).toEqual([]);
    });

    it('a legacy fingerprint of a scoreless no-result, content unchanged: no change', () => {
      const d = diffPosts(legacy(fingerprintPosts(posts(abandoned))), posts(abandoned));
      expect(d.changes).toEqual([]);
      expect(d.signature).toBe(EMPTY_POSTS_DIFF_SIGNATURE);
    });

    it('the whole legacy KZN weekend, unchanged: no change', () => {
      expect(diffPosts(legacy(fp), base).changes).toEqual([]);
    });

    it('new fingerprint, a no-result gaining scores: no line, no affected slide, the empty signature', () => {
      const d = diffPosts(
        fingerprintPosts(posts(abandoned)),
        posts({ ...abandoned, homeScore: '6/0 (1)', awayScore: '0/0' }),
      );
      expect(d.changes).toEqual([]);
      expect(d.affectedSlides).toEqual([]);
      expect(d.signature).toBe(EMPTY_POSTS_DIFF_SIGNATURE);
    });

    it('nor for a no-result (not abandoned)', () => {
      const nr = { ...abandoned, method: 'no-result' } as const;
      const d = diffPosts(fingerprintPosts(posts(nr)), posts({ ...nr, homeScore: '6/0 (1)' }));
      expect(d.changes).toEqual([]);
    });

    it('a legacy fingerprint (no q) whose no-result gains scores reads as changed once (accepted)', () => {
      const d = diffPosts(
        legacy(fingerprintPosts(posts(abandoned))),
        posts({ ...abandoned, homeScore: '6/0 (1)' }),
      );
      // No misleading score line; the slide reads as updated.
      expect(d.changes.map((c) => c.kind)).toEqual(['slide-changed']);
    });

    it('a quiet score that changes or goes still flags', () => {
      const scored = { ...abandoned, homeScore: '6/0 (1)' };
      const fp1 = fingerprintPosts(posts(scored));
      expect(lines(diffPosts(fp1, posts({ ...scored, homeScore: '8/0 (1.2)' })))).toContain(
        'Chatsworth Sporting v Rhythm DHSOB: score 6/0 → 8/0',
      );
      expect(lines(diffPosts(fp1, posts(abandoned)))).toContain(
        'Chatsworth Sporting v Rhythm DHSOB: score 6/0 → no score',
      );
    });

    it('a no-result that becomes a result still flags', () => {
      const d = diffPosts(
        fingerprintPosts(posts(abandoned)),
        posts({
          homeScore: '120/4 (20)',
          awayScore: '100/9 (20)',
          winner: 'home',
          method: 'normal',
          noResult: false,
        }),
      );
      expect(d.changes.map((c) => c.kind)).toContain('status');
      expect(d.signature).not.toBe(EMPTY_POSTS_DIFF_SIGNATURE);
    });

    it('abandoned → no result (a status change) still flags, with no score line for the gained score', () => {
      const d = diffPosts(
        fingerprintPosts(posts(abandoned)),
        posts({ ...abandoned, method: 'no-result', homeScore: '6/0 (1)' }),
      );
      expect(lines(d)).toEqual(['Chatsworth Sporting v Rhythm DHSOB: now no result']);
    });

    it('a result that becomes abandoned (scores gone) says so, with no "→ no score" lines', () => {
      const d = diffAgainst(
        withResult('s-prem-g1', 'f12', {
          homeScore: null,
          awayScore: null,
          winner: 'none',
          method: 'abandoned',
          noResult: true,
        }),
      );
      const mine = d.changes.filter((c) => c.subject === 'Chatsworth United v Delta');
      expect(mine.map((c) => c.text)).toContain('Chatsworth United v Delta: match now abandoned');
      expect(mine.some((c) => /no score/.test(c.text))).toBe(false);
      expect(mine.some((c) => c.kind === 'score' || c.kind === 'overs')).toBe(false);
    });

    it('a played result’s score change still flags', () => {
      expect(
        diffAgainst(withResult('s-prem-g1', 'f12', { awayScore: '68/1 (5.2)' })).changes.map(
          (c) => c.kind,
        ),
      ).toContain('score');
    });
  });

  it('a card that moves to another page is mapped onto the CURRENT slide ids', () => {
    const small = { ...KZN_WEEKEND, options: { cardsPerSlide: 1 } };
    const fp1 = fingerprintPosts(buildWeekendPosts(small));
    // f10 drops out of the window, so f12 moves from page 3 to page 2.
    const now = buildWeekendPosts({
      ...small,
      series: small.series.map((s) =>
        s.id === PREM_G1.id
          ? {
              ...s,
              fixtures: s.fixtures.map((f) =>
                (f as { id: string }).id === 'f10' ? { ...(f as object), date: '2026-10-25' } : f,
              ),
            }
          : s,
      ),
    });
    const d = diffPosts(fp1, now);
    for (const id of d.affectedSlides) expect(now.slides.some((s) => s.id === id)).toBe(true);
    expect(d.changes.find((c) => c.kind === 'card-removed')!.text).toBe(
      'Hillary/Malvern v Umzinto: no longer in the posts',
    );
    expect(lines(d)).toContain('Premier League · Results · Group 1: slide no longer needed');
  });

  it('the signature is deterministic and tracks the change list', () => {
    const a = withResult('s-prem-g1', 'f12', { awayScore: '68/1 (5.2)' });
    const b = withResult('s-prem-g1', 'f12', { awayScore: '69/1 (5.2)' });
    expect(diffAgainst(a).signature).toBe(diffAgainst(a).signature);
    expect(diffAgainst(a).signature).not.toBe(diffAgainst(b).signature);
    expect(diffAgainst(a).signature).not.toBe(EMPTY_POSTS_DIFF_SIGNATURE);
  });
});

describe('isPostsFingerprint', () => {
  const clone = (): PostsFingerprint => JSON.parse(JSON.stringify(fp));

  it('rejects the wrong version, a bad shape and bad types', () => {
    expect(isPostsFingerprint(null)).toBe(false);
    expect(isPostsFingerprint({ ...clone(), v: 2 })).toBe(false);
    expect(isPostsFingerprint({ ...clone(), from: 'yesterday' })).toBe(false);
    const noSides = clone();
    (noSides.cards['s-prem-g1:f10'] as unknown as { sides: unknown[] }).sides = [];
    expect(isPostsFingerprint(noSides)).toBe(false);
    const plainName = clone();
    // A BAT "hash" that is really a name is refused.
    (plainName.cards['s-prem-g1:f10'].sides[0] as { bat: string }).bat = 'Arlo Testwell 78';
    expect(isPostsFingerprint(plainName)).toBe(false);
    const status = clone();
    (status.cards['s-prem-g1:f10'] as { status: string }).status = 'won';
    expect(isPostsFingerprint(status)).toBe(false);
  });

  it('rejects anything over the size and count limits', () => {
    const long = clone();
    long.cards['s-prem-g1:f10'].label = 'x'.repeat(POSTS_FINGERPRINT_LIMITS.maxText + 1);
    expect(isPostsFingerprint(long)).toBe(false);
    const many = clone();
    for (let i = 0; i <= POSTS_FINGERPRINT_LIMITS.maxSlides; i++)
      many.slides[`results:x:y:${i}`] = { h: 'ab', t: 't' };
    expect(isPostsFingerprint(many)).toBe(false);
    const big = clone();
    // Within every count, but over the byte cap.
    for (let i = 0; i < POSTS_FINGERPRINT_LIMITS.maxSlides - 50; i++)
      big.slides[`s${i}`] = { h: 'a'.repeat(64), t: '€'.repeat(POSTS_FINGERPRINT_LIMITS.maxText) };
    for (let i = 0; i < 150; i++)
      big.logs[`l${i}`] = { label: '€'.repeat(200), rows: 'a', order: 'a', slides: [] };
    expect(Object.keys(big.slides).length).toBeLessThanOrEqual(POSTS_FINGERPRINT_LIMITS.maxSlides);
    expect(JSON.stringify(big).length).toBeLessThan(POSTS_FINGERPRINT_LIMITS.maxBytes); // chars
    expect(isPostsFingerprint(big)).toBe(false);
  });
});
