/**
 * Dolphins Pipeline × medicoach — the KZN Coastal weekend carousel, ported from
 * kzn-weekly-results/posts/*.dc.html (brand rules in that repo's CLAUDE.md).
 */
import { paginationForTemplate } from '../../../../packages/engine/src/resultPostTemplates';
import type { ResultPostTemplate, SlideProps } from '../types';
import { seasonOf } from './format';
import { LogsSlide } from './LogsSlide';
import { PerformancesSlide } from './PerformancesSlide';
import { ResultsSlide } from './ResultsSlide';
import { RoundUpSlide } from './RoundUpSlide';

function DolphinsPipelineSlide({
  slide,
  posts,
  total,
  displayIndex,
  overrides,
  season,
}: SlideProps) {
  const common = {
    posts,
    total,
    displayIndex,
    overrides: overrides ?? {},
    season: season ?? seasonOf(posts.to),
  };
  switch (slide.kind) {
    case 'roundup':
      return <RoundUpSlide slide={slide} {...common} />;
    case 'performances':
      return <PerformancesSlide slide={slide} {...common} />;
    case 'results':
      return <ResultsSlide slide={slide} {...common} />;
    case 'logs':
      return <LogsSlide slide={slide} {...common} />;
  }
}

const ID = 'dolphins-pipeline';

export const dolphinsPipeline: ResultPostTemplate = {
  id: ID,
  label: 'Dolphins Pipeline (KZN Coastal)',
  size: 1080,
  // Single source shared with the API, which paginates the slides (engine resultPostTemplates).
  pagination: paginationForTemplate(ID),
  Slide: DolphinsPipelineSlide,
};
