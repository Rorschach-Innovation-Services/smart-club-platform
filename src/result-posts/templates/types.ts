import type { ComponentType } from 'react';
import type {
  PaginationOptions,
  PostSlide,
  WeekendPosts,
} from '../../../packages/engine/src/resultPosts';

/** Per-slide text the admin edited. Undefined ⇒ automatic; an empty highlight hides it. */
export interface SlideOverrides {
  title?: string;
  highlight?: string;
}

export interface SlideProps {
  slide: PostSlide;
  posts: WeekendPosts;
  /** Slides shown after hiding — the "NN / total" footer. */
  total: number;
  /** 1-based position after hiding. */
  displayIndex: number;
  overrides: SlideOverrides;
  /** "2026/27"; derived from the weekend's dates when absent. */
  season?: string;
}

export interface ResultPostTemplate {
  id: string;
  label: string;
  /** Square artboard edge in CSS px; exported at pixelRatio 1. */
  size: 1080;
  /** Passed to the API / engine so slides are paginated for this template's space. */
  pagination?: Partial<PaginationOptions>;
  Slide: ComponentType<SlideProps>;
}
