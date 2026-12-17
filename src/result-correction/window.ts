/**
 * The result-correction window as the UI pre-checks it (contract §9; medicoach is the
 * authority). The rule itself lives in ONE place, shared with the API's submit check:
 * `packages/api/src/correction-window.ts` (fixture day 00:00 → day + 8 00:00, union time via
 * `TENANT_UTC_OFFSET_MINUTES`). An undated fixture, or one whose date is still TBC, is outside it.
 */
export {
  correctionWindowBounds,
  correctionWindowOpen,
} from '../../packages/api/src/correction-window';
