/**
 * TEST-ONLY Node preload (`NODE_OPTIONS=--import <this file>`): shifts this process's clock by
 * E2E_CLOCK_OFFSET_MS (`Date.now()` and `new Date()` with no arguments), so a script that reads
 * the real clock runs as if at another moment. The results-posts suite runs the CSA import
 * script (packages/api/scripts/import-csa-scorecards.ts) at the same moment as the API's pinned
 * results-posts clock, so the script's Monday 18:00 hold is decided the same way on any day.
 * Nothing in production loads it. With no offset (or 0) it changes nothing.
 */
const offset = Number(process.env.E2E_CLOCK_OFFSET_MS || 0);

if (Number.isFinite(offset) && offset !== 0) {
  const RealDate = Date;
  class ShiftedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(RealDate.now() + offset);
      else super(...args);
    }

    static now() {
      return RealDate.now() + offset;
    }
  }
  globalThis.Date = ShiftedDate;
}
