/**
 * Results-post templates. A tenant's `resultPosts.template` names one of these; the admin
 * page renders every slide through its `Slide` component and exports it at `size` px.
 * Templates only draw — the rules live in the engine (`buildWeekendPosts`).
 */
import { dolphinsPipeline } from './dolphins-pipeline';
import type { ResultPostTemplate } from './types';

export type { ResultPostTemplate, SlideOverrides, SlideProps } from './types';

const TEMPLATES: Record<string, ResultPostTemplate> = {
  [dolphinsPipeline.id]: dolphinsPipeline,
};

/** The template with this id, or null when none is registered (show the EmptyState). */
export function getTemplate(id: string | null | undefined): ResultPostTemplate | null {
  if (!id) return null;
  return Object.prototype.hasOwnProperty.call(TEMPLATES, id) ? TEMPLATES[id] : null;
}

export function listTemplates(): ResultPostTemplate[] {
  return Object.values(TEMPLATES);
}
