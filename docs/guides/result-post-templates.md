# Adding a results-posts template for a new client

Each union's weekend results posts are drawn by a **template**: a set of React components that
turn the engine's model into 1080 × 1080 slides. The data, rules and slide list are shared
(`packages/engine/src/resultPosts.ts`); a template only decides how a slide looks. Why it works
this way: [ADR 0026](../architecture/0026-result-posts.md). The model's shape:
[docs/api/result-posts.md](../api/result-posts.md).

The reference template is `dolphins-pipeline` (KZN Coastal). Copy it and change the look.

## Before you start

Agree the style with the union first: a sample post for each slide kind (round-up, top
performances, results, logs), their logo row and order, colours, fonts and footer text. Get
the logo files with transparent backgrounds and **written permission** to use the sponsors'
logos. Check the font licences (below).

## 1. Folder layout

```
src/result-posts/templates/<template-id>/
  index.tsx              the ResultPostTemplate export; switches on slide.kind
  Frame.tsx              artboard, background, logo row, footer "NN / total"
  RoundUpSlide.tsx       slide.kind 'roundup'
  PerformancesSlide.tsx  slide.kind 'performances'
  ResultsSlide.tsx       slide.kind 'results'
  LogsSlide.tsx          slide.kind 'logs'
  format.ts              dates, season, short names (no Intl: PNGs must not depend on locale)
  styles.css             @font-face + every rule scoped under .rp-<template-id>
public/result-posts/<template-id>/   background and logos
public/fonts/<family>/               woff2 files + the licence file
```

`<template-id>` is lower-case letters, digits and dashes, at most 40 characters (the operator
route validates it), e.g. `lions-gauteng`.

## 2. The `SlideProps` contract

`src/result-posts/templates/types.ts`:

```ts
interface SlideProps {
  slide: PostSlide; // one slide from posts.slides (round-up, performances, results, logs)
  posts: WeekendPosts; // the whole weekend (dates, leagues, warnings)
  total: number; // slides shown after hiding: the "NN / total" footer
  displayIndex: number; // 1-based position after hiding
  overrides: SlideOverrides; // { title?, highlight? } the admin edited; '' highlight = hide it
  season?: string; // "2026/27"; derive from posts.to when absent
}

interface ResultPostTemplate {
  id: string;
  label: string;
  size: 1080;
  pagination?: Partial<PaginationOptions>;
  Slide: ComponentType<SlideProps>;
}
```

Rules every template must follow:

- **Draw, don't decide.** All text comes from props. Never re-sort cards, recompute points or
  pick BAT/BOWL in a template. If a rule is wrong, fix it in the engine for everyone.
- **Footer numbers** come from `displayIndex` and `total`, never from `slide.index` (hiding a
  slide renumbers the rest).
- **Honour overrides:** `overrides.title ?? slide.title`, and the highlight override (an empty
  string hides the highlight).
- **The page reads two markers** from your markup: the artboard root must carry
  `data-rp-slide` (the export draws that node), and the automatic highlight must carry
  `data-testid="rp-highlight"` (the Edit text panel shows it as the automatic text).
- The root is exactly 1080 × 1080 px with `overflow: hidden`. The preview scales it with a
  CSS transform; don't size anything from the viewport.
- Show `TBC` where the model gives `null` (BAT/BOWL, NRR), and no BAT/BOWL lines on
  abandoned, no-result and awaiting cards.

## 3. Assets and fonts

- **Images:** put them in `public/result-posts/<template-id>/` and reference them through
  `import.meta.env.BASE_URL` (see `dolphins-pipeline/Frame.tsx`). Use plain `<img>` tags, not
  CSS backgrounds, so the export can wait for them to decode. Keep the background under
  about 500 KB.
- **Opaque artboard:** every slide must be fully opaque at its corners and edges (an opaque
  background colour or image covering the whole 1080 × 1080). The export treats a transparent
  corner or edge as images still loading and keeps redrawing; a template with transparent
  edges never exports ("This template has see-through edges, so the image can't be checked.
  Ask your Smart Club contact.").
- **Fonts:** self-host woff2 files under `public/fonts/<family>/`, next to the font's licence
  file (OFL or Apache 2.0 are fine; never commercial fonts without a licence that allows
  embedding in images). The `@fontsource/*` npm packages are a convenient source: copy the
  woff2 files and the licence, and record the package and version in `public/fonts/README.md`.
- **Family names:** declare every face in `styles.css` under a template-only name prefixed
  `RP ` (`'RP Montserrat'`, `'RP Permanent Marker'`), with `font-display: block`. Never reuse
  a name the app already loads (the app's Montserrat comes from Google Fonts); a clash makes
  the export embed the wrong file.
- **Scope all CSS** under `.rp-<template-id>` so nothing leaks into the admin page.

## 4. Pagination

How many cards fit a results slide and how many log rows fit a logs slide depend on the
layout, and they decide the slide ids. Add an entry to
`packages/engine/src/resultPostTemplates.ts`:

```ts
export const RESULT_POST_TEMPLATE_PAGINATION = {
  'dolphins-pipeline': { cardsPerSlide: 3, logGroupsPerSlide: 2, logRowsPerSlide: 16 },
  '<template-id>': { cardsPerSlide: 4, logRowsPerSlide: 12 },
};
```

Set `pagination: paginationForTemplate(ID)` on the template export. The API, the SPA and the
sync's change check all read this one entry, so they page a weekend the same way. Unlisted
options fall back to `DEFAULT_POSTS_PAGINATION`. Changing an entry later changes slide ids:
admins' saved edits for that weekend are dropped and a watched weekend reports slides as
changed.

## 5. Register it

Add the export to `TEMPLATES` in `src/result-posts/templates/index.ts`.

## 6. Tests

- **DOM tests** next to `src/result-posts/templates.dom.test.tsx`: build a weekend with the
  engine fixture (`packages/engine/src/__fixtures__/kzn-17-18-oct-2026.ts`, or a trimmed set
  from the client's own weekend) and check each slide kind: logo order, footer `NN / total`,
  BAT/BOWL and TBC, the BP column with and without a bonus, overrides, and that every slide of
  the weekend renders without throwing.
- **Made-up player names only.** Fixtures, tests, seeds and screenshots that get committed
  use invented, clearly fictional player names ("Arlo Testwell", "Mika Nobody"), never names
  from a real scorecard: these are amateur players' personal details. Keep the real scores and
  figures if you need the maths to reproduce; team and club names can stay.
- **Render check:** copy `e2e/result-posts.e2e.ts` for the new template, or point it at a
  tenant using it. It downloads a real PNG and checks 1080 × 1080, the background, and the
  brush font (by serving another font file under the brush font's URL and checking that the
  heading changes). A second test aborts the brush font's request and checks that the export
  stops with a "Could not make the images" message and downloads nothing. Run it on Chromium
  and WebKit:

  ```bash
  npx playwright test e2e/result-posts.e2e.ts
  npx playwright test --config e2e/webkit.config.ts e2e/result-posts.e2e.ts
  ```

- `npm test && npm run typecheck && npm run lint`.

## 7. Visual check

Run `npm run dev:local:demo` and switch the demo tenant to the new template (temporarily set
`DEMO_RESULT_POSTS_TEMPLATE` in `packages/api/src/seed-demo-result-posts.ts`, or `PUT
/platform/tenants/<t>` as the operator). Open `/admin/result_posts` as Administrator, download
the ZIP and put the PNGs side by side with the union's sample posts. Check long team names,
a TBC card, a two-page log and a weekend with one league only.

## 8. Switch the tenant on

Operator-only, after the union signs off the samples. Follow
[result-posts-enable.md](../runbooks/result-posts-enable.md) with the new template id:
`features.resultPosts: true`, `resultPosts: { template: '<template-id>' }`, and the
league `points` the union uses.
