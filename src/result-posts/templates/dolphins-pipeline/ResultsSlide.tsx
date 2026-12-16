import {
  resultsSlideHighlights,
  type CardSide,
  type PostSlide,
  type ResultCard,
  type WeekendPosts,
} from '../../../../packages/engine/src/resultPosts';
import { Frame, Highlight, REGION, sentences, Title } from './Frame';
import { cardsDateLabel, groupTag, shortTeamName } from './format';
import type { SlideOverrides } from '../types';

type ResultsSlideData = Extract<PostSlide, { kind: 'results' }>;

interface Props {
  slide: ResultsSlideData;
  posts: WeekendPosts;
  season: string;
  displayIndex: number;
  total: number;
  overrides: SlideOverrides;
}

/** BAT / BOWL figures, or an italic "TBC" when the engine couldn't pick one. */
function Figure({ text }: { text: string | null | undefined }) {
  return text ? <span className="fig">{text}</span> : <span className="tbc">TBC</span>;
}

/**
 * Only a match decided on the field has BAT/BOWL lines: not a forfeit, nor a result with no
 * winner, nor one with no result.
 */
const hasPlay = (c: ResultCard) =>
  c.status === 'tie' || (c.status === 'result' && !c.forfeit && !!c.winnerName);

function SideRows({ side, card }: { side: CardSide; card: ResultCard }) {
  return (
    <div className="tb" data-testid="rp-side">
      <div className={side.isWinner ? 't win' : 't'}>
        <span className="n">{side.name}</span>
        <span className="sc">{side.score ?? ''}</span>
        <span className="ov">{side.overs ?? ''}</span>
      </div>
      {hasPlay(card) && (
        <div className="pf">
          <span className="tag">BAT</span>
          <Figure text={side.bat?.text} />
          <span className="dot">•</span>
          <span className="tag bw">BOWL</span>
          <Figure text={side.bowl?.text} />
        </div>
      )}
    </div>
  );
}

function Outcome({ card }: { card: ResultCard }) {
  const venue = card.venue ? <span className="v">{card.venue}</span> : null;
  if (card.status === 'result' && card.winnerName) {
    const winner = card.sides.find((s) => s.isWinner);
    const short = shortTeamName(card.winnerName, card.winnerShortName ?? winner?.shortName);
    if (card.forfeit)
      return (
        // "Forfeit · awarded to <winner>": the panel's small line, then the winner, like "won by".
        <div className="by" data-testid="rp-forfeit">
          <span className="w">Forfeit · awarded to</span>
          <b>{short}</b>
          {venue}
        </div>
      );
    return (
      <div className="by">
        <span className="w">{card.margin ? `${short} won by` : short}</span>
        <b>{card.margin ?? 'Won'}</b>
        {venue}
      </div>
    );
  }
  const label =
    card.status === 'tie'
      ? 'Match tied'
      : card.status === 'abandoned'
        ? 'Abandoned'
        : card.status === 'no-result'
          ? 'No result'
          : card.status === 'awaiting'
            ? 'Result to come'
            : 'Result';
  return (
    <div className={card.status === 'tie' ? 'by' : 'by nr'}>
      <b>{label}</b>
      {venue}
    </div>
  );
}

/** The engine highlights that belong on this slide: its cards, plus its group's unbeaten leader. */
function autoHighlight(slide: ResultsSlideData, posts: WeekendPosts): string {
  return sentences(resultsSlideHighlights(posts, slide).map((h) => h.text));
}

export function ResultsSlide({ slide, posts, season, displayIndex, total, overrides }: Props) {
  const league = posts.leagues.find((l) => l.key === slide.leagueKey);
  // Name the group when the league has several, and always in the "Other" section.
  const named = slide.subtitle !== 'Results' || !!league?.isOther;
  // "KZN Coastal · T20 · Group 1", like the originals; the format is left out when unknown.
  const kicker = [REGION, slide.format, named ? slide.groupLabel : null]
    .filter(Boolean)
    .join(' · ');
  const dates = cardsDateLabel(
    slide.cards.map((c) => c.date),
    posts.from,
    posts.to,
  );
  const pageNote = slide.pages > 1 ? ` · ${slide.page} of ${slide.pages}` : '';
  const highlight = overrides.highlight ?? autoHighlight(slide, posts);
  const names = slide.cards.flatMap((c) => c.sides.map((s) => s.name));
  const tag = groupTag(slide.groupLabel);
  return (
    <Frame season={season} displayIndex={displayIndex} total={total} className="results">
      <Title
        kicker={kicker}
        heading={overrides.title ?? slide.title}
        sub={`Results · ${dates}${pageNote}`}
      />
      <Highlight text={highlight} bold={names} />
      <div className="brush">Results</div>
      <div className="list">
        {slide.cards.map((card) => (
          <div className="res" key={card.key} data-testid="rp-card">
            <div className="grp">{tag}</div>
            <div className="teams">
              {card.sides.map((side) => (
                <SideRows key={side.teamId || side.name} side={side} card={card} />
              ))}
            </div>
            <Outcome card={card} />
          </div>
        ))}
      </div>
      {slide.cards.some(hasPlay) && (
        <div className="key">
          <span className="tag">BAT</span> top scorer <span className="tag bw">BOWL</span> best
          bowling — for each team
        </div>
      )}
    </Frame>
  );
}
