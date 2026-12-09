/**
 * Scales for the report's vector charts (SCRUM-837). Pure arithmetic: every
 * function here maps data to page coordinates or picks axis ticks, and is
 * tested directly, so a chart's geometry is checked before anything draws.
 */

export type LinearScale = {
  /** The domain's lower and upper ends after rounding to ticks. */
  min: number;
  max: number;
  step: number;
  ticks: number[];
  /** A value's coordinate. Values outside the domain are clamped to it. */
  at: (value: number) => number;
};

/** 1, 2, 2.5, 5 and 10 times a power of ten: the steps an axis reads easily. */
const STEPS = [1, 2, 2.5, 5, 10];

/**
 * The smallest "nice" step that covers `span` in at most `maxTicks - 1`
 * intervals. With `integer`, a step is never fractional and never 2.5 below
 * 10, so a count axis never reads "0.5 users".
 */
export const niceStep = (
  span: number,
  maxTicks: number,
  integer: boolean,
): number => {
  if (!(span > 0)) return 1;
  const rough = span / Math.max(1, maxTicks - 1);
  // A count axis never steps by less than one.
  if (integer && rough <= 1) return 1;
  const power = 10 ** Math.floor(Math.log10(rough));
  for (const multiple of STEPS) {
    const step = multiple * power;
    if (integer && (step < 1 || !Number.isInteger(step))) continue;
    if (step >= rough - 1e-9) return step;
  }
  return 10 * power;
};

/**
 * A linear scale over `[min, max]` mapped onto `[start, end]` (`end` may be
 * less than `start`, as on a y axis growing upward).
 *
 * - `zero`: the domain includes 0. Bars and columns always pass it, so a
 *   bar's length is proportional to its value.
 * - An all-zero or empty domain becomes `[0, 1]`, so the axis still draws
 *   and every mark sits on the baseline.
 */
export const linearScale = ({
  min: dataMin,
  max: dataMax,
  start,
  end,
  maxTicks,
  zero,
  integer = true,
}: {
  min: number;
  max: number;
  start: number;
  end: number;
  maxTicks: number;
  zero: boolean;
  integer?: boolean;
}): LinearScale => {
  let low = Number.isFinite(dataMin) ? dataMin : 0;
  let high = Number.isFinite(dataMax) ? dataMax : 0;
  if (zero) {
    low = Math.min(0, low);
    high = Math.max(0, high);
  }
  if (high === low) {
    if (high === 0) {
      high = 1;
    } else {
      // A flat non-zero series: open the domain one step either side.
      const pad = niceStep(Math.abs(high) || 1, maxTicks, integer);
      low = zero ? Math.min(0, low) : low - pad;
      high = high + pad;
    }
  }
  let step = niceStep(high - low, maxTicks, integer);
  let min = Math.floor(low / step) * step;
  let max = Math.ceil(high / step) * step;
  // Rounding both ends out can add a tick; widen the step until it fits.
  while (Math.round((max - min) / step) + 1 > maxTicks) {
    step = niceStep((max - min) * 1.0001, maxTicks - 1, integer) || step * 2;
    min = Math.floor(low / step) * step;
    max = Math.ceil(high / step) * step;
  }
  const ticks: number[] = [];
  for (let tick = min; tick <= max + step / 1e6; tick += step) {
    ticks.push(Math.round(tick * 1e6) / 1e6);
  }
  const at = (value: number) => {
    const clamped = Math.min(max, Math.max(min, value));
    return start + ((clamped - min) / (max - min)) * (end - start);
  };
  return { min, max, step, ticks, at };
};

export type BandScale = {
  /** The width of one category's slot. */
  step: number;
  /** The centre of slot `index`. */
  centre: (index: number) => number;
  /** A mark's thickness: a share of the slot, capped. */
  thickness: number;
};

/** `count` equal slots across `[start, end]`. */
export const bandScale = ({
  count,
  start,
  end,
  fill,
  maxThickness,
}: {
  count: number;
  start: number;
  end: number;
  fill: number;
  maxThickness: number;
}): BandScale => {
  const step = count > 0 ? (end - start) / count : end - start;
  return {
    step,
    centre: (index) => start + step * (index + 0.5),
    thickness: Math.max(0.5, Math.min(maxThickness, step * fill)),
  };
};

/** Compact tick text: 950, 1,200, 12K, 1.2M. One style per axis. */
export const tickLabel = (value: number, axisMax: number): string => {
  const sign = value < 0 ? "-" : "";
  const magnitude = Math.abs(value);
  if (axisMax >= 10_000) {
    if (axisMax >= 1_000_000) {
      const millions = magnitude / 1_000_000;
      return `${sign}${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
    }
    const thousands = magnitude / 1_000;
    return `${sign}${Number.isInteger(thousands) ? thousands : thousands.toFixed(1)}K`;
  }
  return `${sign}${magnitude.toLocaleString("en-US", { maximumFractionDigits: 1 })}`;
};

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

const parts = (date: string) => {
  const [year, month, day] = date.split("-").map(Number);
  return { year, month, day };
};

/** "2026-12-07" → weekday 0 (Sunday) to 6, read as a calendar date. */
const weekdayOf = (date: string) => {
  const { year, month, day } = parts(date);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
};

export type DateTick = { index: number; label: string };

/**
 * Which periods of a date axis get a label, and what it says.
 *
 * `dates` are the periods' first days ("YYYY-MM-DD"), one per column. The
 * spacing adapts to the plot width: every period when they fit, then every
 * 2nd, every Monday (daily), every 2nd or 4th week (weekly), and beyond that
 * the first period of each month (or each quarter), labelled with the month,
 * with the year added at the first label and at January. No label is ever
 * closer than `minSpacing` to the last, so labels cannot collide.
 */
export const dateTicks = ({
  dates,
  granularity,
  width,
  minSpacing,
}: {
  dates: readonly string[];
  granularity: "daily" | "weekly";
  width: number;
  minSpacing: number;
}): DateTick[] => {
  const count = dates.length;
  if (count === 0) return [];
  const step = width / count;

  const dayLabel = (date: string, withYear: boolean) => {
    const { year, month, day } = parts(date);
    return `${MONTHS[month - 1]} ${day}${withYear ? `, ${year}` : ""}`;
  };

  const spaced = (indices: number[]) => {
    const kept: number[] = [];
    for (const index of indices) {
      const last = kept[kept.length - 1];
      if (last === undefined || (index - last) * step >= minSpacing) {
        kept.push(index);
      }
    }
    return kept;
  };

  const everyNth = (n: number, offset = 0) => {
    const indices: number[] = [];
    for (let index = offset; index < count; index += n) indices.push(index);
    return indices;
  };

  // Short series: a day-and-month label on every n-th period.
  const dayCandidates: number[][] =
    granularity === "daily"
      ? [
          everyNth(1),
          everyNth(2),
          everyNth(7, (8 - weekdayOf(dates[0])) % 7),
          everyNth(14, (8 - weekdayOf(dates[0])) % 7),
        ]
      : [everyNth(1), everyNth(2), everyNth(4)];
  const maxDayLabels = Math.floor(width / (minSpacing * 1.15));
  for (const indices of dayCandidates) {
    if (indices.length > 0 && indices.length <= maxDayLabels) {
      const kept = spaced(indices);
      return kept.map((index, position) => ({
        index,
        label: dayLabel(
          dates[index],
          position === 0 && count > 1 && crossesYear(dates),
        ),
      }));
    }
  }

  // Long series: the first period of each month, then of each quarter. The
  // first period is a month start only if it begins that month (a week
  // counts if it holds the 1st), so a range opening on Oct 15 is not
  // labelled "Oct" at a point two weeks into it.
  const monthStarts: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const current = parts(dates[index]);
    const previous = index > 0 ? parts(dates[index - 1]) : null;
    const startsMonth = previous
      ? previous.month !== current.month
      : current.day <= (granularity === "weekly" ? 7 : 1);
    if (startsMonth) monthStarts.push(index);
  }
  if (monthStarts.length === 0) monthStarts.push(0);
  // Every month, then every second month, then quarters, then half-years:
  // the first spacing at which no label has to be dropped, so labels are
  // always evenly spaced in calendar terms.
  const monthOf = (index: number) => parts(dates[index]).month;
  const candidates = [
    monthStarts,
    monthStarts.filter((_, position) => position % 2 === 0),
    monthStarts.filter(
      (index, position) => position === 0 || (monthOf(index) - 1) % 3 === 0,
    ),
    monthStarts.filter(
      (index, position) => position === 0 || (monthOf(index) - 1) % 6 === 0,
    ),
  ];
  const fits = candidates.find(
    (indices) => spaced(indices).length === indices.length,
  );
  const indices = fits ?? spaced(candidates[candidates.length - 1]);
  return indices.map((index, position) => {
    const { year, month } = parts(dates[index]);
    const withYear = position === 0 || month === 1;
    return {
      index,
      label: `${MONTHS[month - 1]}${withYear ? ` ${year}` : ""}`,
    };
  });
};

const crossesYear = (dates: readonly string[]) =>
  dates.length > 0 &&
  parts(dates[0]).year !== parts(dates[dates.length - 1]).year;
