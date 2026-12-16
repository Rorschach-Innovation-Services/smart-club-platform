import type {
  PerformanceEntry,
  PerformanceList,
  PostSlide,
  WeekendPosts,
} from '../../../../packages/engine/src/resultPosts';
import { Frame, Highlight, sentences, Title } from './Frame';
import { dateRange } from './format';
import type { SlideOverrides } from '../types';

type PerformancesSlideData = Extract<PostSlide, { kind: 'performances' }>;

interface Props {
  slide: PerformancesSlideData;
  posts: WeekendPosts;
  season: string;
  displayIndex: number;
  total: number;
  overrides: SlideOverrides;
}

const CATEGORY_LABEL: Record<PerformanceList['category'], string> = {
  men: 'Men',
  women: 'Women',
  mixed: 'Mixed',
};

function Entry({ p }: { p: PerformanceEntry }) {
  return (
    <div className="pe" data-testid="rp-performance">
      <div>
        <div className="n">{p.name}</div>
        <div className="c">{p.teamName}</div>
      </div>
      <div>
        <div className="f">{p.figure}</div>
        <div className="x">{p.detail}</div>
      </div>
    </div>
  );
}

function Section({
  heading,
  lists,
  pick,
}: {
  heading: string;
  lists: PerformanceList[];
  pick: (l: PerformanceList) => PerformanceEntry[];
}) {
  const cols = lists.filter((l) => pick(l).length);
  if (!cols.length) return null;
  return (
    <>
      <div className="brush">{heading}</div>
      <div className={cols.length === 1 ? 'pc one' : 'pc'}>
        {cols.map((l) => (
          <div key={l.category}>
            {lists.length > 1 && <div className="colh">{CATEGORY_LABEL[l.category]}</div>}
            {pick(l).map((p) => (
              <Entry key={`${p.cardKey}:${p.name}:${p.figure}`} p={p} />
            ))}
          </div>
        ))}
      </div>
    </>
  );
}

export function PerformancesSlide({ slide, posts, season, displayIndex, total, overrides }: Props) {
  const entries = slide.lists.flatMap((l) => [...l.batting, ...l.bowling]);
  const leagues = [...new Set(entries.map((e) => e.leagueLabel))];
  const kicker = leagues.length && leagues.length <= 2 ? leagues.join(' & ') : 'All leagues';
  const auto = sentences(
    posts.roundUp.highlights
      .filter((h) => h.kind === 'hundred' || h.kind === 'five-for')
      .slice(0, 2)
      .map((h) => h.text),
  );
  const highlight = overrides.highlight ?? auto;
  return (
    <Frame season={season} displayIndex={displayIndex} total={total} className="perf">
      <Title
        kicker={kicker}
        heading={overrides.title ?? slide.title}
        sub={dateRange(posts.from, posts.to)}
      />
      <Highlight text={highlight} bold={entries.map((e) => e.name)} />
      <Section heading="Batting" lists={slide.lists} pick={(l) => l.batting} />
      <Section heading="Bowling" lists={slide.lists} pick={(l) => l.bowling} />
    </Frame>
  );
}
