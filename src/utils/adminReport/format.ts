/**
 * Number and date wording for the admin analytics PDF (SCRUM-837). One
 * place, so every figure in the report is written the same way.
 */

/** 5,118 */
export const integer = (value: number) => value.toLocaleString("en-US");

/**
 * "71.6%", or `null` when there is nothing to take a share of. Callers print
 * nothing (or say so) rather than "NaN%" or a share of zero.
 */
export const percent = (
  numerator: number,
  denominator: number,
  digits = 1,
): string | null =>
  denominator > 0
    ? `${((numerator / denominator) * 100).toFixed(digits)}%`
    : null;

/** "23.5", or `null` when the denominator is zero. */
export const ratio = (
  numerator: number,
  denominator: number,
  digits = 1,
): string | null =>
  denominator > 0 ? (numerator / denominator).toFixed(digits) : null;

const parts = (date: string) => date.split("-").map(Number);

/** "2026-12-07" as "Dec 7, 2026", read as a calendar date so no zone shifts it. */
export const dateLabel = (date: string, withYear = true): string => {
  const [year, month, day] = parts(date);
  return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    ...(withYear ? { year: "numeric" } : {}),
  });
};

/** "Nov 9 – Dec 8, 2026", or "Dec 29, 2025 – Jan 4, 2026" across a year. */
export const rangeLabel = (startDate: string, endDate: string): string => {
  if (startDate === endDate) return dateLabel(startDate);
  const sameYear = startDate.slice(0, 4) === endDate.slice(0, 4);
  return `${dateLabel(startDate, !sameYear)} – ${dateLabel(endDate)}`;
};

/** "Dec 8, 2026, 12:00 PM EST": the collection time, in Boston. */
export const bostonDateTime = (iso: string): string =>
  new Date(iso).toLocaleString("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
