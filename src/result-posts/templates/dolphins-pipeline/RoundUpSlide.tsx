import {
  ROUNDUP_MAX_LEADERS,
  type PostSlide,
  type WeekendPosts,
} from '../../../../packages/engine/src/resultPosts';
import { Frame, Highlight, REGION, Title } from './Frame';
import { dateRange, leaderLine, shortTeamName, withoutSponsor } from './format';
import type { SlideOverrides } from '../types';

type RoundUpSlideData = Extract<PostSlide, { kind: 'roundup' }>;

interface Props {
  slide: RoundUpSlideData;
  posts: WeekendPosts;
  season: string;
  displayIndex: number;
  total: number;
  overrides: SlideOverrides;
}

/**
 * Five rows of three fill the space between the stats and the footer; the engine warns
 * (`roundup-truncated`) when there are more.
 */
const MAX_LEADERS = ROUNDUP_MAX_LEADERS;
/** Up to three rows of leaders get the larger, roomier cards. */
const ROOMY_LEADERS = 9;
/** Roomy card height by row count: fewer rows ⇒ taller cards, so the slide fills evenly. */
const ROOMY_ROW_PX = [0, 190, 168, 132];
/**
 * Dense cards (10–15 leaders) wrap a name to two lines of smaller type: the sponsor prefix is
 * dropped, and a name still longer than two lines' worth is shortened (`shortTeamName`).
 */
const DENSE_NAME_MAX = 40;
const denseName = (name: string) => shortTeamName(withoutSponsor(name), null, DENSE_NAME_MAX);

interface Stat {
  figure: string;
  label: string;
  detail?: string;
}

function stats(posts: WeekendPosts, slide: RoundUpSlideData): Stat[] {
  const cards = posts.leagues.flatMap((l) => l.groups.flatMap((g) => g.cards));
  // The engine's counts, as the carousel caption uses; no "0 competitions" tile.
  const { matches, competitions } = posts.counts;
  const out: Stat[] = [
    { figure: String(matches), label: matches === 1 ? 'match played' : 'matches played' },
  ];
  if (competitions > 0)
    out.push({
      figure: String(competitions),
      label: competitions === 1 ? 'competition' : 'competitions',
    });

  const big = slide.highlights.find((h) => h.kind === 'biggest-margin');
  const bigCard = big && cards.find((c) => c.key === big.cardKey);
  const m = bigCard?.margin && /^(\d+)\s+(.+)$/.exec(bigCard.margin);
  if (bigCard && m)
    out.push({
      figure: m[1],
      label: `${m[2]} · biggest win`,
      // Short names (sponsor prefix dropped), as in the results cards' winner panel.
      detail: bigCard.sides.map((sd) => shortTeamName(sd.name, sd.shortName)).join(' v '),
    });

  const bowling = posts.performances.flatMap((l) => l.bowling);
  const fig = (f: string) => f.split('/').map(Number) as [number, number];
  const best = [...bowling].sort((a, b) => {
    const [aw, ar] = fig(a.figure);
    const [bw, br] = fig(b.figure);
    return bw - aw || ar - br;
  })[0];
  if (best) out.push({ figure: best.figure, label: 'best figures', detail: best.name });
  return out;
}

/** The "swipe" arrow, drawn: "→" isn't in the self-hosted Montserrat latin subset. */
function SwipeArrow() {
  return (
    <svg className="arr" width="26" height="14" viewBox="0 0 26 14" aria-hidden="true">
      <path
        d="M1 7h22M17 1.5 23 7l-6 5.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function RoundUpSlide({ slide, posts, season, displayIndex, total, overrides }: Props) {
  const multi = new Map(posts.leagues.map((l) => [l.key, l.groups.length > 1]));
  const leaders = slide.leaders.slice(0, MAX_LEADERS);
  const tiles = stats(posts, slide);
  const roomy = leaders.length <= ROOMY_LEADERS;
  return (
    <Frame
      season={season}
      displayIndex={displayIndex}
      total={total}
      className={roomy ? 'roundup' : 'roundup dense'}
    >
      <Title
        big
        kicker={`${REGION} · ${season} Season`}
        heading={overrides.title ?? slide.title}
        sub={dateRange(posts.from, posts.to)}
      />
      {overrides.highlight && <Highlight text={overrides.highlight} />}
      {/* Stats at the top, the swipe line just above the footer, leaders centred between. */}
      <div className="ru">
        <div
          className="stats"
          style={{ gridTemplateColumns: `repeat(${tiles.length}, minmax(0, 1fr))` }}
        >
          {tiles.map((t) => (
            <div className="st" key={t.label}>
              <b>{t.figure}</b>
              <span>
                {t.label}
                {t.detail && <i>{t.detail}</i>}
              </span>
            </div>
          ))}
        </div>
        {leaders.length > 0 && (
          <div className="ru-leaders">
            <div className="brush">{slide.subtitle || 'Log leaders'}</div>
            <div
              className={roomy ? 'ld roomy' : 'ld'}
              style={
                roomy
                  ? {
                      gridAutoRows: `minmax(${ROOMY_ROW_PX[Math.ceil(leaders.length / 3)]}px, auto)`,
                    }
                  : undefined
              }
            >
              {leaders.map((l) => (
                <div className="ldc" key={`${l.leagueKey}:${l.groupKey}`} data-testid="rp-leader">
                  <div className="c">
                    {multi.get(l.leagueKey) ? `${l.leagueLabel} · ${l.groupLabel}` : l.leagueLabel}
                  </div>
                  <div className="n">{roomy ? l.name : denseName(l.name)}</div>
                  <div className="p">{leaderLine(l)}</div>
                </div>
              ))}
            </div>
          </div>
        )}
        <div className="swipe">
          Every result, log &amp; top performer{' '}
          <span>
            — swipe <SwipeArrow />
          </span>
        </div>
      </div>
    </Frame>
  );
}
