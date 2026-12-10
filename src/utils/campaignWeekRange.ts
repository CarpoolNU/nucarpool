import {
  addCalendarDays,
  easternDateOf,
  easternWeekStartOf,
} from "../server/analytics/easternCalendar";

/**
 * The growth chart's date slider, in Monday-start Boston weeks (SCRUM-829).
 *
 * The slider holds **week indices**, not timestamps. A week in
 * America/New_York is 167 or 169 hours across a DST transition, so a slider
 * stepping in fixed milliseconds drifts an hour off Monday midnight at every
 * transition it crosses, and its labels drift with it. An index is mapped to
 * its Monday by plain-date arithmetic (`addCalendarDays`), which is exact.
 *
 * Pure and free of Prisma, so the browser can import it.
 */

/**
 * The widest selection the slider allows, in weeks. 52 Monday weeks is 364
 * days, inside the server's 366-day cap on a campaign range; a 53rd week
 * would reach 371. `campaignWeekRange.test.ts` checks the two agree.
 */
export const MAX_CHART_WEEKS = 52;

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** The weeks the slider can reach: from the earliest data to this week. */
export type WeekAxis = {
  firstMonday: string;
  /** The Monday of the week containing `now`. */
  lastMonday: string;
  weekCount: number;
};

export const weekAxis = (earliest: Date, now: Date): WeekAxis => {
  const currentMonday = easternWeekStartOf(now);
  const earliestMonday = easternWeekStartOf(earliest);
  // A row dated in the future (clock skew, a fixture) must not leave an
  // axis that ends before it begins.
  const firstMonday =
    earliestMonday < currentMonday ? earliestMonday : currentMonday;
  // Plain dates are UTC-anchored, where a week is exactly WEEK_MS.
  const weekCount =
    Math.round(
      (Date.parse(currentMonday) - Date.parse(firstMonday)) / WEEK_MS,
    ) + 1;
  return { firstMonday, lastMonday: currentMonday, weekCount };
};

/** The Monday at slider position `index`. */
export const mondayAt = (axis: WeekAxis, index: number): string =>
  addCalendarDays(axis.firstMonday, 7 * index);

export type WeekSelection = [number, number];

/** The last {@link MAX_CHART_WEEKS} weeks, or every week if there are fewer. */
export const defaultSelection = (axis: WeekAxis): WeekSelection => [
  Math.max(0, axis.weekCount - MAX_CHART_WEEKS),
  axis.weekCount - 1,
];

/**
 * `next`, narrowed to at most {@link MAX_CHART_WEEKS} weeks by moving the
 * handle the admin did *not* drag, so the one under their pointer stays where
 * they put it. With the whole track dragged both move and the span is kept.
 */
export const clampSelection = (
  next: readonly number[],
  previous: WeekSelection,
): WeekSelection => {
  const start = Math.min(next[0], next[1]);
  const end = Math.max(next[0], next[1]);
  if (end - start < MAX_CHART_WEEKS) {
    return [start, end];
  }
  const startMoved = start !== previous[0];
  return startMoved
    ? [start, start + MAX_CHART_WEEKS - 1]
    : [end - MAX_CHART_WEEKS + 1, end];
};

/**
 * The Boston dates a selection covers: its first Monday to its last Sunday,
 * or to today if that Sunday has not come yet. The server refuses a range
 * that ends in the future, so the current week is cut at today.
 */
export const rangeForSelection = (
  axis: WeekAxis,
  selection: WeekSelection,
  now: Date,
): { startDate: string; endDate: string } => {
  const today = easternDateOf(now);
  const lastSunday = addCalendarDays(mondayAt(axis, selection[1]), 6);
  return {
    startDate: mondayAt(axis, selection[0]),
    endDate: lastSunday < today ? lastSunday : today,
  };
};
