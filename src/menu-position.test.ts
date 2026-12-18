import { describe, it, expect } from 'vitest';
import { placeMenu } from './menu-position';

const viewport = { width: 390, height: 800 };
const menu = { width: 200, height: 150 };
const at = (top: number, left = 300) => ({ top, bottom: top + 28, left, right: left + 28 });

describe('placeMenu', () => {
  it('opens below the button, right edges lined up, when it fits', () => {
    expect(placeMenu(at(100), menu, viewport)).toEqual({ top: 132, left: 128, above: false });
  });

  it('opens above the button when there is no room below', () => {
    // Button 700–728: 64px below, 688px above.
    expect(placeMenu(at(700), menu, viewport)).toEqual({ top: 546, left: 128, above: true });
  });

  it('caps the height to the roomier side when it fits on neither', () => {
    const p = placeMenu(at(300), { width: 200, height: 900 }, viewport);
    // 300 - 4 - 8 = 288 above; 800 - 328 - 4 - 8 = 460 below.
    expect(p).toEqual({ top: 332, left: 128, above: false, maxHeight: 460 });
  });

  it('stays inside the viewport horizontally', () => {
    // Right-aligned to a button at the far left would start off-screen.
    expect(placeMenu(at(100, 10), menu, viewport).left).toBe(8);
    // Left-aligned to a button at the far right would run off the right edge.
    expect(placeMenu(at(100, 360), menu, viewport, 'start').left).toBe(390 - 200 - 8);
  });
});
