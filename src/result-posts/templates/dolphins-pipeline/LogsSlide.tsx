import type { PostSlide, WeekendPosts } from '../../../../packages/engine/src/resultPosts';
import type { PointsRules } from '../../../../packages/engine/src/standings';
import { Frame, Highlight, REGION, Title } from './Frame';
import { formatNrr, longDate } from './format';
import type { SlideOverrides } from '../types';

type LogsSlideData = Extract<PostSlide, { kind: 'logs' }>;

interface Props {
  slide: LogsSlideData;
  posts: WeekendPosts;
  season: string;
  displayIndex: number;
  total: number;
  overrides: SlideOverrides;
}

/** Row density: few rows get the roomy EMCU look, 13+ the compact Vets Promotion look. */
function density(rows: number): 'roomy' | 'normal' | 'compact' {
  if (rows <= 9) return 'roomy';
  if (rows <= 12) return 'normal';
  return 'compact';
}

function pointsOf(posts: WeekendPosts, slide: LogsSlideData): PointsRules | null {
  const league = posts.leagues.find((l) => l.key === slide.leagueKey);
  const keys = new Set(slide.groups.map((g) => g.groupKey));
  return league?.groups.find((g) => keys.has(g.key) && g.log)?.log?.points ?? null;
}

function PointsKey({ points, hasBonus }: { points: PointsRules | null; hasBonus: boolean }) {
  return (
    <div className="lkey">
      {points && (
        <>
          <b>{points.win} pts</b> per win ·{' '}
        </>
      )}
      {hasBonus && points?.bonus && (
        <>
          <b>+{points.bonus.points} bonus</b> when the winner&apos;s run rate is at least{' '}
          {points.bonus.minRunRateRatio}× the loser&apos;s ·{' '}
        </>
      )}
      Sorted by points, then NRR
    </div>
  );
}

export function LogsSlide({ slide, posts, season, displayIndex, total, overrides }: Props) {
  const rows = slide.groups.reduce((n, g) => n + g.rows.length, 0);
  const anyBonus = slide.groups.some((g) => g.hasBonus);
  // An NR column when any row on the slide has a no result, so P = W + L + T + NR adds up.
  const anyNr = slide.groups.some((g) => g.rows.some((r) => r.noResult > 0));
  const single = slide.groups.length === 1 && !slide.groups[0].continued;
  const league = posts.leagues.find((l) => l.key === slide.leagueKey);
  // A league with one group needs no "Group" heading unless the log is split; the "Other"
  // section always names its series.
  const showGroupHeading = !!league?.isOther || (league?.groups.length ?? 2) > 1 || !single;
  // "KZN Coastal · T20" when every group on the slide shares a format; else the season.
  const formats = new Set(slide.groups.map((g) => g.format));
  const format = formats.size === 1 ? [...formats][0] : undefined;
  return (
    <Frame
      season={season}
      displayIndex={displayIndex}
      total={total}
      className={`logs ${density(rows)}`}
    >
      <Title
        kicker={`${REGION} · ${format ?? season}`}
        heading={overrides.title ?? slide.title}
        sub={`Logs after ${longDate(posts.to)}`}
      />
      {overrides.highlight && <Highlight text={overrides.highlight} />}
      {slide.groups.map((g) => {
        const cls = [g.hasBonus ? 'r' : 'r nobp', anyNr ? 'withnr' : ''].filter(Boolean).join(' ');
        return (
          <div className="blk" key={`${g.groupKey}:${g.rows[0]?.pos ?? 0}`} data-testid="rp-log">
            {showGroupHeading && (
              <div className="brush">
                {g.groupLabel}
                {g.continued ? ' (cont.)' : ''}
              </div>
            )}
            <div className={`${cls} hd`}>
              <div>#</div>
              <div className="tm">Team</div>
              <div>P</div>
              <div>W</div>
              <div>L</div>
              <div>T</div>
              {anyNr && <div>NR</div>}
              {g.hasBonus && <div>BP</div>}
              <div>NRR</div>
              <div>PTS</div>
            </div>
            {g.rows.map((r) => {
              const nrr = formatNrr(r.nrr);
              return (
                <div
                  className={r.pos === 1 ? `${cls} lead` : cls}
                  key={r.teamId || r.name}
                  data-testid="rp-log-row"
                >
                  <div className="ps">{r.pos}</div>
                  <div className="tm">{r.name}</div>
                  <div>{r.played}</div>
                  <div>{r.won}</div>
                  <div>{r.lost}</div>
                  <div>{r.tied}</div>
                  {anyNr && <div>{r.noResult}</div>}
                  {g.hasBonus && <div>{r.bonusPoints ?? 0}</div>}
                  <div className={nrr ? undefined : 'tbc'}>{nrr ?? 'TBC'}</div>
                  <div className="pts">{r.points}</div>
                </div>
              );
            })}
          </div>
        );
      })}
      <PointsKey points={pointsOf(posts, slide)} hasBonus={anyBonus} />
    </Frame>
  );
}
