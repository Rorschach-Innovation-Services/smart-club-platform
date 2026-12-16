import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import {
  buildWeekendPosts,
  type PostSlide,
  type WeekendPosts,
} from '../../packages/engine/src/resultPosts';
import { KZN_WEEKEND } from '../../packages/engine/src/__fixtures__/kzn-17-18-oct-2026';
import { getTemplate, listTemplates } from './templates';
import type { SlideOverrides } from './templates';

const template = getTemplate('dolphins-pipeline')!;
const posts = buildWeekendPosts({ ...KZN_WEEKEND, options: template.pagination });
const slideById = (id: string) => posts.slides.find((s) => s.id === id)!;

function renderSlide(
  slide: PostSlide,
  opts: {
    overrides?: SlideOverrides;
    displayIndex?: number;
    total?: number;
    p?: WeekendPosts;
  } = {},
) {
  const { Slide } = template;
  return render(
    <Slide
      slide={slide}
      posts={opts.p ?? posts}
      total={opts.total ?? posts.slides.length}
      displayIndex={opts.displayIndex ?? slide.index}
      overrides={opts.overrides ?? {}}
    />,
  );
}

describe('template registry', () => {
  it('finds the Dolphins Pipeline template by id', () => {
    expect(template.id).toBe('dolphins-pipeline');
    expect(template.size).toBe(1080);
    expect(template.pagination?.logRowsPerSlide).toBe(16);
    expect(listTemplates().map((t) => t.id)).toContain('dolphins-pipeline');
  });

  it('returns null for an unknown or missing id', () => {
    expect(getTemplate('nope')).toBeNull();
    expect(getTemplate('toString')).toBeNull();
    expect(getTemplate(undefined)).toBeNull();
    expect(getTemplate('')).toBeNull();
  });
});

describe('Dolphins Pipeline slides (KZN Coastal, 17–18 Oct 2026)', () => {
  it('frame: logo row in brand order and the footer with season and NN / total', () => {
    renderSlide(slideById('results:premier:group-1:1'), { displayIndex: 3, total: 19 });
    const logos = screen
      .getAllByRole('img')
      .map((i) => i.getAttribute('alt'))
      .filter(Boolean);
    expect(logos.slice(0, 4)).toEqual([
      'Castle Lager',
      'Hollywoodbets Kingsmead 100',
      'Hollywoodbets Dolphins',
      'medicoach',
    ]);
    expect(screen.getByText('Dolphins Pipeline · KZN Coastal 2026/27')).toBeInTheDocument();
    expect(screen.getByText('03 / 19')).toBeInTheDocument();
    expect(screen.getByText(/Powered by/)).toBeInTheDocument();
  });

  it('results: BAT/BOWL lines per team, winner panel, venue, and TBC when unknown', () => {
    renderSlide(slideById('results:premier:group-1:1'));
    expect(screen.getByText('Premier League')).toBeInTheDocument();
    expect(screen.getByText('Results · Sat 17 – Sun 18 October 2026')).toBeInTheDocument();
    const cards = screen.getAllByTestId('rp-card');
    expect(cards).toHaveLength(3);

    const hm = within(cards[0]);
    expect(hm.getByText('Arlo Testwell 78 (46)')).toBeInTheDocument();
    expect(hm.getByText('Jasper Mockford 3/19')).toBeInTheDocument();
    expect(hm.getByText('Elias Notreal 1/16')).toBeInTheDocument();
    expect(hm.getByText('H/Malvern won by')).toBeInTheDocument();
    expect(hm.getByText('63 runs')).toBeInTheDocument();
    expect(hm.getByText('Kingsmead Oval')).toBeInTheDocument();
    expect(hm.getAllByText('G1')).toHaveLength(1);

    // Chatsworth United v Delta has no scorecard yet: all four lines are TBC.
    const cd = within(cards[2]);
    expect(cd.getAllByText('TBC')).toHaveLength(4);
    expect(cd.getByText('Delta won by')).toBeInTheDocument();
    expect(cd.getByText('9 wickets')).toBeInTheDocument();
  });

  it('results: automatic highlight from the engine, replaced or hidden by an override', () => {
    const slide = slideById('results:premier:group-1:1');
    const { unmount } = renderSlide(slide);
    expect(screen.getByTestId('rp-highlight')).toHaveTextContent(
      /Hillary\/Malvern made it 5 from 5.*Delta chased 65 in 5\.2 overs/,
    );
    unmount();

    const edited = renderSlide(slide, {
      overrides: { title: 'Premier League Round 5', highlight: 'Delta are flying.' },
    });
    expect(screen.getByText('Premier League Round 5')).toBeInTheDocument();
    expect(screen.getByTestId('rp-highlight')).toHaveTextContent('Delta are flying.');
    edited.unmount();

    renderSlide(slide, { overrides: { highlight: '' } });
    expect(screen.queryByTestId('rp-highlight')).toBeNull();
  });

  it('results: abandoned and awaiting cards show no BAT/BOWL lines', () => {
    renderSlide(slideById('results:premier-women:premier-women:1'));
    const cards = screen.getAllByTestId('rp-card');
    expect(within(cards[0]).getByText('Abandoned')).toBeInTheDocument();
    expect(within(cards[0]).queryByText('BAT')).toBeNull();
    expect(within(cards[1]).getByText('Result to come')).toBeInTheDocument();
    expect(within(cards[1]).queryByText('BOWL')).toBeNull();
    // The played match still gets its (TBC) lines.
    expect(within(cards[2]).getAllByText('TBC')).toHaveLength(4);
  });

  it('logs: BP column shown when the league has a bonus', () => {
    renderSlide(slideById('logs:premier:group-1:1'));
    expect(screen.getByText('Logs after 18 October 2026')).toBeInTheDocument();
    const blocks = screen.getAllByTestId('rp-log');
    expect(blocks).toHaveLength(2);
    expect(within(blocks[0]).getByText('Group 1')).toBeInTheDocument();
    expect(within(blocks[0]).getByText('BP')).toBeInTheDocument();
    const rows = within(blocks[0]).getAllByTestId('rp-log-row');
    expect(rows.map((r) => Array.from(r.children).map((c) => c.textContent))[0]).toEqual([
      '1',
      'Hillary/Malvern',
      '5',
      '5',
      '0',
      '0',
      '4',
      '+3.429',
      '24',
    ]);
    expect(screen.getByText(/bonus/)).toBeInTheDocument();
  });

  it('logs: BP column hidden when there is no bonus, NRR TBC when it cannot be judged', () => {
    renderSlide(slideById('logs:_other:union-friendlies:1'));
    expect(screen.queryByText('BP')).toBeNull();
    expect(screen.getAllByTestId('rp-log-row')[0].children).toHaveLength(8);
    expect(screen.queryByText(/bonus/)).toBeNull();
    expect(screen.getByText('+0.050')).toBeInTheDocument();
    expect(screen.getByText('−0.050')).toBeInTheDocument();

    renderSlide(slideById('logs:premier-women:premier-women:1'));
    expect(screen.getAllByText('TBC').length).toBeGreaterThan(0);
  });

  it('kickers name the match format like the originals, and omit it cleanly when unknown', () => {
    const { unmount } = renderSlide(slideById('results:premier:group-1:1'));
    expect(screen.getByText('KZN Coastal · T20 · Group 1')).toBeInTheDocument();
    unmount();

    const logs = renderSlide(slideById('logs:premier:group-1:1'));
    expect(screen.getByText('KZN Coastal · T20')).toBeInTheDocument();
    logs.unmount();

    const women = renderSlide(slideById('results:premier-women:premier-women:1'));
    expect(screen.getByText('KZN Coastal · T20')).toBeInTheDocument();
    women.unmount();

    const p = buildWeekendPosts({
      ...KZN_WEEKEND,
      series: KZN_WEEKEND.series.map((s) => ({ ...s, maxOvers: undefined as unknown as number })),
      options: template.pagination,
    });
    const find = (id: string) => p.slides.find((s) => s.id === id)!;
    const r = renderSlide(find('results:premier:group-1:1'), { p });
    expect(screen.getByText('KZN Coastal · Group 1')).toBeInTheDocument();
    r.unmount();
    renderSlide(find('logs:premier:group-1:1'), { p });
    expect(screen.getByText('KZN Coastal · 2026/27')).toBeInTheDocument();
  });

  it('round-up with 10–15 leaders: dense cards drop a sponsor prefix from long names', () => {
    const slide = slideById('roundup:all:all:1');
    if (slide.kind !== 'roundup') throw new Error('expected the round-up');
    const base = slide.leaders[0];
    const leaders = Array.from({ length: 12 }, (_, i) => ({
      ...base,
      groupKey: `g${i}`,
      groupLabel: `Group ${i + 1}`,
      name: i === 1 ? 'Hollywoodbets Chatsworth Sporting' : `Team ${i + 1}`,
    }));
    const { container } = renderSlide({ ...slide, leaders });
    expect(container.querySelector('.roundup.dense')).not.toBeNull();
    const cards = screen.getAllByTestId('rp-leader');
    expect(cards).toHaveLength(12);
    expect(cards[1]).toHaveTextContent('Chatsworth Sporting');
    expect(cards[1]).not.toHaveTextContent('Hollywoodbets');
  });

  it('round-up: stats tiles and log leaders', () => {
    renderSlide(slideById('roundup:all:all:1'), { displayIndex: 1, total: 12 });
    expect(screen.getByText('Weekend round-up')).toBeInTheDocument();
    expect(screen.getByText('KZN Coastal · 2026/27 Season')).toBeInTheDocument();
    expect(screen.getByText('Sat 17 – Sun 18 October 2026')).toBeInTheDocument();
    expect(screen.getByText('117')).toBeInTheDocument();
    expect(screen.getByText('6/8')).toBeInTheDocument();
    const leaders = screen.getAllByTestId('rp-leader');
    expect(leaders[0]).toHaveTextContent('Premier League · Group 1');
    expect(leaders[0]).toHaveTextContent('Hillary/Malvern');
    expect(leaders[0]).toHaveTextContent('24 pts · W5 L0');
    expect(screen.getByText('01 / 12')).toBeInTheDocument();
  });

  it('performances: batting and bowling lists with figures', () => {
    renderSlide(slideById('performances:all:all:1'));
    expect(screen.getByText('Top performances')).toBeInTheDocument();
    expect(screen.getByText('Batting')).toBeInTheDocument();
    expect(screen.getByText('Bowling')).toBeInTheDocument();
    const entries = screen.getAllByTestId('rp-performance');
    expect(entries[0]).toHaveTextContent('Arlo Testwell');
    expect(entries[0]).toHaveTextContent('78');
    expect(entries[0]).toHaveTextContent('46 balls');
    expect(screen.getByText('6/8')).toBeInTheDocument();
    expect(screen.getByTestId('rp-highlight')).toHaveTextContent('Xan Fauxman 6/8');
  });

  it('renders every slide kind of the weekend without throwing', () => {
    for (const s of posts.slides) {
      const { unmount, container } = renderSlide(s);
      expect(container.querySelector('.rp-dolphins-pipeline')).not.toBeNull();
      unmount();
    }
  });
});

describe('Dolphins Pipeline: edge cases', () => {
  it('logs: an NR column when a row on the slide has a no result, so the row adds up', () => {
    const slide = slideById('logs:premier-women:premier-women:1');
    if (slide.kind !== 'logs') throw new Error('expected a logs slide');
    expect(slide.groups[0].rows.some((r) => r.noResult > 0)).toBe(true);
    renderSlide(slide);
    const header = screen.getAllByTestId('rp-log')[0].querySelector('.hd')!;
    expect(Array.from(header.children).map((c) => c.textContent)).toEqual([
      '#',
      'Team',
      'P',
      'W',
      'L',
      'T',
      'NR',
      'BP',
      'NRR',
      'PTS',
    ]);
    for (const row of screen.getAllByTestId('rp-log-row')) {
      const [, , p, w, l, t, nr] = Array.from(row.children).map((c) => Number(c.textContent));
      expect(w + l + t + nr).toBe(p);
    }
  });

  it('logs: no NR column when nobody on the slide has one', () => {
    renderSlide(slideById('logs:premier:group-1:1'));
    expect(screen.queryByText('NR')).toBeNull();
  });

  it('results: a forfeit names the winner and has no BAT/BOWL lines', () => {
    const p = buildWeekendPosts({
      ...KZN_WEEKEND,
      results: KZN_WEEKEND.results.map((r) =>
        r.seriesId === 's-prem-g1' && r.fixtureId === 'f10'
          ? { ...r, method: 'forfeit', homeScore: null, awayScore: null, summary: null }
          : r,
      ),
      options: template.pagination,
    });
    const slide = p.slides.find((s) => s.id === 'results:premier:group-1:1')!;
    renderSlide(slide, { p });
    const card = screen
      .getAllByTestId('rp-card')
      .find((c) => c.textContent?.includes('Hillary/Malvern'))!;
    expect(within(card).getByTestId('rp-forfeit')).toHaveTextContent(
      'Forfeit · awarded toH/Malvern',
    );
    expect(within(card).queryByText('BAT')).toBeNull();
    expect(within(card).queryByText('TBC')).toBeNull();
  });

  it('round-up: tiles use the engine’s counts, “Other” series included', () => {
    const p = buildWeekendPosts({
      ...KZN_WEEKEND,
      series: KZN_WEEKEND.series.filter((s) => s.id === 's-friendly'),
      options: template.pagination,
    });
    const slide = p.slides.find((s) => s.kind === 'roundup')!;
    renderSlide(slide, { p });
    expect(screen.getByText('match played').previousSibling).toHaveTextContent('1');
    expect(screen.getByText('competition').previousSibling).toHaveTextContent('1');
  });

  it('round-up: no “competitions” tile when no match was played', () => {
    const p = buildWeekendPosts({ ...KZN_WEEKEND, results: [], options: template.pagination });
    const slide = p.slides.find((s) => s.kind === 'roundup')!;
    renderSlide(slide, { p });
    expect(screen.getByText('matches played').previousSibling).toHaveTextContent('0');
    expect(screen.queryByText(/^competitions?$/)).toBeNull();
  });
});
