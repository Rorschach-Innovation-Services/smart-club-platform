/**
 * Where a portaled, position:fixed popover menu goes, next to the button that opened it.
 *
 * The menu opens below the trigger when it fits, above when it doesn't and there is more
 * room there, and otherwise on the roomier side capped to that height (it then scrolls
 * inside itself). Horizontally it lines up with the trigger's right edge (`align: 'end'`)
 * or left edge (`'start'`), then is clamped so it never leaves the viewport.
 */
export type MenuPlacement = {
  top: number;
  left: number;
  /** Opened above the trigger. */
  above: boolean;
  /** Set only when the menu is taller than the room on the chosen side. */
  maxHeight?: number;
};

type Rect = { top: number; bottom: number; left: number; right: number };

export const MENU_GAP = 4;
export const VIEWPORT_MARGIN = 8;

export function placeMenu(
  trigger: Rect,
  menu: { width: number; height: number },
  viewport: { width: number; height: number },
  align: 'start' | 'end' = 'end',
): MenuPlacement {
  const m = VIEWPORT_MARGIN;
  const wanted = align === 'end' ? trigger.right - menu.width : trigger.left;
  const left = Math.max(m, Math.min(wanted, viewport.width - menu.width - m));

  const spaceBelow = viewport.height - trigger.bottom - MENU_GAP - m;
  const spaceAbove = trigger.top - MENU_GAP - m;
  if (menu.height <= spaceBelow) return { top: trigger.bottom + MENU_GAP, left, above: false };
  const above = spaceAbove > spaceBelow;
  const room = Math.max(0, above ? spaceAbove : spaceBelow);
  const height = Math.min(menu.height, room);
  return {
    top: above ? trigger.top - MENU_GAP - height : trigger.bottom + MENU_GAP,
    left,
    above,
    maxHeight: menu.height > room ? room : undefined,
  };
}
