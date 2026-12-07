import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";
import { SCHEDULE_TIMEZONE } from "../../utils/scheduleTime";

dayjs.extend(utc);
dayjs.extend(timezone);

/**
 * Calendar days and Monday-start weeks in `America/New_York`, the reporting
 * standard (SCRUM-824, decided 2026-12-07): every count that is "per day" or
 * "per week" means a Boston calendar day, or a Monday-to-Sunday Boston week.
 *
 * The weekly admin report digest was the first reader and these helpers began
 * as private functions in `reportDigestWindow.ts`. They live here so the
 * analytics baseline and any later reporting job derive days and weeks the
 * same way the digest does, rather than re-deriving them and disagreeing at a
 * DST transition. `reportDigestWindow.ts` re-exports `weekContaining` so its
 * callers did not change.
 *
 * **This module is in the report-digest Lambda bundle.** It must import
 * nothing beyond `dayjs` and `utils/scheduleTime` — in particular nothing that
 * reaches `browserEnv` or `serverEnv`, which would make the Lambda demand
 * variables it is never given. See `.github/workflows/lambda-bundle.yml`.
 *
 * `SCHEDULE_TIMEZONE` is imported rather than respelled: the project has one
 * local zone, and a second constant holding the same string is how two
 * readers come to disagree. The database README makes the same argument for
 * schedule times.
 *
 * ## Why this cannot be arithmetic on a fixed number of milliseconds
 *
 * A week in `America/New_York` is 168 hours for most of the year, **167 hours
 * across the March transition and 169 across the November one**, and a day is
 * 23 or 25 hours on the transition dates. Every figure below was measured
 * rather than reasoned about, because this is the kind of claim that is easy
 * to get backwards.
 *
 * So a boundary cannot be found by stepping a week from the other one:
 *
 *   Mon 2026-10-26 00:00 EDT + 168h  ->  Sun 2026-11-01 23:00 EST  (an hour short)
 *   Mon 2026-03-02 00:00 EST + 168h  ->  Mon 2026-03-09 01:00 EDT  (an hour over)
 *   Mon 2026-11-02 00:00 EST - 168h  ->  Mon 2026-10-26 01:00 EDT  (an hour over)
 *
 * and the *date* a boundary falls on cannot be found that way either.
 * Subtracting six days of real time from Sunday 2026-11-01 23:00 EST — the
 * last evening of the week beginning Monday the 26th — gives Tuesday
 * 2026-10-27 00:00 EDT. The answer is Tuesday; the correct answer is Monday
 * the 26th, and the hour gained at the transition is the whole error.
 *
 * `dayjs`'s own `subtract(6, "day")` on a zone-aware instant does not make
 * that mistake, because it preserves the wall clock rather than the elapsed
 * time. It is still not what this file leans on: that behaviour is a property
 * of the timezone plugin rather than of the arithmetic, and the same call
 * returns an instant carrying the *original* offset (the measured result
 * formats as `Mon 2026-10-26 23:00 -05:00`, on a date that was actually
 * UTC-4). Correct date, hour adrift. Depending on which half of that a reader
 * needs, it is either right or wrong, and that is not a thing to build on.
 *
 * So the day arithmetic runs on a UTC-anchored plain date, where a day is
 * exactly 24 hours by definition and calendar arithmetic is exact with no
 * plugin behaviour in the way, and only the final midnight is resolved back
 * into the zone.
 *
 * ## Why midnight is safe to resolve
 *
 * `dayjs.tz("YYYY-MM-DD 00:00:00", zone)` has to pick an offset, and at a DST
 * transition one local time does not exist and another happens twice. Neither
 * can be midnight in `America/New_York`: US transitions occur at 02:00 local,
 * so 00:00 exists exactly once on every date. A zone that transitioned at
 * midnight would make this ambiguous, which is the reason this paragraph is
 * here rather than the fact being left implicit.
 */

/** A half-open interval of instants: `start` inclusive, `end` exclusive. */
export type EasternInterval = {
  /** A Boston midnight, as a UTC instant. */
  start: Date;
  /** The Boston midnight that closes the interval, exclusive. */
  end: Date;
};

/** The shape of a plain calendar date, before checking that it exists. */
const CALENDAR_DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Whether `value` is a real `YYYY-MM-DD` calendar date.
 *
 * The shape alone admits `2026-02-30`, which `dayjs.utc` silently rolls over
 * into March, so the parsed date has to format back to the same string.
 */
export const isCalendarDate = (value: string): boolean =>
  CALENDAR_DATE_SHAPE.test(value) &&
  dayjs.utc(value).format("YYYY-MM-DD") === value;

/**
 * A plain calendar date in the target zone, as a UTC-anchored `dayjs`.
 *
 * The conversion to a string and back is what drops the offset: `format` reads
 * the zone-local date, and `dayjs.utc` re-anchors those digits somewhere with
 * no DST, which is the only place day arithmetic is exact. See the note above.
 */
export const localCalendarDate = (instant: Date) =>
  dayjs.utc(dayjs(instant).tz(SCHEDULE_TIMEZONE).format("YYYY-MM-DD"));

/** Resolves a plain `YYYY-MM-DD` to that date's midnight in the zone. */
export const zoneMidnight = (calendarDate: string): Date =>
  dayjs.tz(`${calendarDate} 00:00:00`, SCHEDULE_TIMEZONE).toDate();

/** The Boston calendar date containing `instant`, as `YYYY-MM-DD`. */
export const easternDateOf = (instant: Date): string =>
  localCalendarDate(instant).format("YYYY-MM-DD");

/**
 * `calendarDate` moved by `days` whole days, which may be negative.
 *
 * Plain-date arithmetic on the UTC anchor, so it is exact across a DST
 * transition — the reason this exists rather than adding 86,400,000 ms.
 */
export const addCalendarDays = (calendarDate: string, days: number): string =>
  dayjs.utc(calendarDate).add(days, "day").format("YYYY-MM-DD");

/**
 * The Boston day named by `calendarDate`, as instants: its midnight to the
 * next one. 24 hours on most dates, 23 on the March transition date and 25 on
 * the November one.
 */
export const easternDay = (calendarDate: string): EasternInterval => ({
  start: zoneMidnight(calendarDate),
  end: zoneMidnight(addCalendarDays(calendarDate, 1)),
});

/** The Boston day containing `instant`. */
export const easternDayContaining = (instant: Date): EasternInterval =>
  easternDay(easternDateOf(instant));

/**
 * The Monday-to-Monday window that `instant` falls inside.
 *
 * Monday is the first day, so an instant on a Sunday belongs to the window
 * that opened six days earlier, not to the one starting the next day.
 */
export const weekContaining = (instant: Date): EasternInterval => {
  const date = localCalendarDate(instant);

  // `day()` is 0 for Sunday, so Monday is 0 days in and Sunday is 6.
  const daysSinceMonday = (date.day() + 6) % 7;
  const monday = date.subtract(daysSinceMonday, "day");

  return {
    start: zoneMidnight(monday.format("YYYY-MM-DD")),
    end: zoneMidnight(monday.add(7, "day").format("YYYY-MM-DD")),
  };
};

/**
 * The Monday that opens the week containing `instant`, as a Boston
 * `YYYY-MM-DD`. This is how a week is labelled in a series.
 *
 * Read back off `weekContaining` rather than computed a second time, so the
 * label and the window can never name different weeks.
 */
export const easternWeekStartOf = (instant: Date): string =>
  easternDateOf(weekContaining(instant).start);

/**
 * The Monday-start week whose Monday is `mondayDate`.
 *
 * Throws on a date that is not a Monday rather than quietly widening to the
 * week around it: a caller passing a Wednesday has a bug, and a window that
 * silently started two days earlier would hide it.
 */
export const easternWeek = (mondayDate: string): EasternInterval => {
  if (dayjs.utc(mondayDate).day() !== 1) {
    throw new Error(`${mondayDate} is not a Monday`);
  }
  return weekContaining(zoneMidnight(mondayDate));
};

/**
 * Every calendar date from `first` to `last`, both inclusive, in order.
 * Empty when `last` is before `first`.
 */
export const calendarDatesBetween = (first: string, last: string): string[] => {
  const dates: string[] = [];
  for (let date = first; date <= last; date = addCalendarDays(date, 1)) {
    dates.push(date);
  }
  return dates;
};
