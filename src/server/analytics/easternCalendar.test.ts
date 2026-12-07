/**
 * Boston calendar days and Monday-start weeks, the reporting standard.
 *
 * Every expected instant below is written as a literal UTC string, worked out
 * from the published offsets (EST is UTC-5, EDT is UTC-4, and the US
 * transitions are at 02:00 local) rather than from this module, so a helper
 * that asserted its own output could not pass. The three transitions are the
 * ones the campaign's reporting will cross: 2026-03-08, 2026-11-01 and
 * 2027-03-14.
 *
 * **CI runs this under UTC, `America/New_York` and `Asia/Kolkata`**
 * (`test.yml`), so a helper that leaned on the host zone fails in at least one
 * arm. `NUCARPOOL_TEST_TZ` is the only way to run the other arms by hand,
 * because `jest.shared.config.js` overwrites `TZ`.
 */

import {
  addCalendarDays,
  calendarDatesBetween,
  easternDateOf,
  easternDay,
  easternDayContaining,
  easternWeek,
  easternWeekStartOf,
  isCalendarDate,
  weekContaining,
  zoneMidnight,
} from "./easternCalendar";
import { weekContaining as digestWeekContaining } from "../reportDigestWindow";

const utc = (iso: string) => new Date(iso);
const iso = (interval: { start: Date; end: Date }) => ({
  start: interval.start.toISOString(),
  end: interval.end.toISOString(),
  hours: (interval.end.getTime() - interval.start.getTime()) / 3_600_000,
});

describe("easternDateOf", () => {
  it("names the Boston date, not the UTC one, in the evening", () => {
    // 23:30 EST on 2026-01-05 is already 04:30 on the 6th in UTC.
    expect(easternDateOf(utc("2026-01-06T04:30:00.000Z"))).toBe("2026-01-05");
  });

  it("changes date exactly at Boston midnight", () => {
    expect(easternDateOf(utc("2026-01-06T04:59:59.999Z"))).toBe("2026-01-05");
    expect(easternDateOf(utc("2026-01-06T05:00:00.000Z"))).toBe("2026-01-06");
  });

  it("moves the midnight by an hour in daylight time", () => {
    expect(easternDateOf(utc("2026-07-07T03:59:59.999Z"))).toBe("2026-07-06");
    expect(easternDateOf(utc("2026-07-07T04:00:00.000Z"))).toBe("2026-07-07");
  });
});

describe("easternDay", () => {
  it("is 24 hours on an ordinary date", () => {
    expect(iso(easternDay("2026-01-05"))).toEqual({
      start: "2026-01-05T05:00:00.000Z",
      end: "2026-01-06T05:00:00.000Z",
      hours: 24,
    });
  });

  it.each([
    // Spring forward: midnight EST to midnight EDT.
    ["2026-03-08", "2026-03-08T05:00:00.000Z", "2026-03-09T04:00:00.000Z", 23],
    // Fall back: midnight EDT to midnight EST.
    ["2026-11-01", "2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z", 25],
    ["2027-03-14", "2027-03-14T05:00:00.000Z", "2027-03-15T04:00:00.000Z", 23],
  ])(
    "spans the DST transition on %s with the right length",
    (date, start, end, hours) => {
      expect(iso(easternDay(date))).toEqual({ start, end, hours });
    },
  );

  it("contains an instant just after the November transition's repeated hour", () => {
    // 01:30 EST on 2026-11-01, the second 01:30 of the night.
    const instant = utc("2026-11-01T06:30:00.000Z");
    expect(easternDateOf(instant)).toBe("2026-11-01");
    expect(iso(easternDayContaining(instant)).hours).toBe(25);
  });

  it("puts the last millisecond of a day in that day and midnight in the next", () => {
    const day = easternDay("2026-03-08");
    expect(easternDateOf(new Date(day.end.getTime() - 1))).toBe("2026-03-08");
    expect(easternDateOf(day.end)).toBe("2026-03-09");
    expect(easternDayContaining(day.end).start).toEqual(day.end);
  });
});

describe("weekContaining (Monday start)", () => {
  it("puts Sunday 23:30 in the week that began the previous Monday", () => {
    // Sunday 2026-03-08 23:30 EDT, the evening of the spring transition.
    expect(iso(weekContaining(utc("2026-03-09T03:30:00.000Z")))).toEqual({
      start: "2026-03-02T05:00:00.000Z",
      end: "2026-03-09T04:00:00.000Z",
      hours: 167,
    });
  });

  it("starts a new week at Monday 00:00", () => {
    expect(iso(weekContaining(utc("2026-03-09T04:00:00.000Z")))).toEqual({
      start: "2026-03-09T04:00:00.000Z",
      end: "2026-03-16T04:00:00.000Z",
      hours: 168,
    });
    expect(iso(weekContaining(utc("2026-03-09T03:59:59.999Z"))).start).toBe(
      "2026-03-02T05:00:00.000Z",
    );
  });

  it("is 169 hours across the November transition", () => {
    // Sunday 2026-11-01 23:30 EST.
    expect(iso(weekContaining(utc("2026-11-02T04:30:00.000Z")))).toEqual({
      start: "2026-10-26T04:00:00.000Z",
      end: "2026-11-02T05:00:00.000Z",
      hours: 169,
    });
  });

  it("is 167 hours across the 2027 March transition", () => {
    // Sunday 2027-03-14 23:30 EDT.
    expect(iso(weekContaining(utc("2027-03-15T03:30:00.000Z")))).toEqual({
      start: "2027-03-08T05:00:00.000Z",
      end: "2027-03-15T04:00:00.000Z",
      hours: 167,
    });
  });

  it("is the very function the report digest uses", () => {
    // Moved, not copied: the digest re-exports this one.
    expect(digestWeekContaining).toBe(weekContaining);
  });
});

describe("easternWeekStartOf", () => {
  it.each([
    [
      "Sunday 23:30 EDT, spring transition night",
      "2026-03-09T03:30:00.000Z",
      "2026-03-02",
    ],
    ["Monday 00:00 EDT after it", "2026-03-09T04:00:00.000Z", "2026-03-09"],
    [
      "Sunday 23:30 EST, autumn transition night",
      "2026-11-02T04:30:00.000Z",
      "2026-10-26",
    ],
    ["Monday 00:00 EST after it", "2026-11-02T05:00:00.000Z", "2026-11-02"],
    [
      "Sunday 23:30 EDT, 2027 transition night",
      "2027-03-15T03:30:00.000Z",
      "2027-03-08",
    ],
    ["Monday 00:00 EDT after it", "2027-03-15T04:00:00.000Z", "2027-03-15"],
    // Monday 00:30 Boston is still Sunday in UTC: the label must follow Boston.
    ["Monday 00:30 EST", "2026-01-05T05:30:00.000Z", "2026-01-05"],
    // Sunday 21:00 Boston is already Monday in UTC.
    ["Sunday 21:00 EST", "2026-01-12T02:00:00.000Z", "2026-01-05"],
  ])("labels %s with its Monday", (_label, instant, monday) => {
    expect(easternWeekStartOf(utc(instant))).toBe(monday);
  });
});

describe("easternWeek", () => {
  it("returns the week a Monday opens", () => {
    expect(iso(easternWeek("2026-10-26"))).toEqual({
      start: "2026-10-26T04:00:00.000Z",
      end: "2026-11-02T05:00:00.000Z",
      hours: 169,
    });
  });

  it("refuses a date that is not a Monday", () => {
    expect(() => easternWeek("2026-10-28")).toThrow("not a Monday");
  });
});

describe("plain-date arithmetic", () => {
  it("steps whole days across a transition", () => {
    expect(addCalendarDays("2026-03-07", 1)).toBe("2026-03-08");
    expect(addCalendarDays("2026-03-08", 1)).toBe("2026-03-09");
    expect(addCalendarDays("2026-11-02", -1)).toBe("2026-11-01");
    expect(addCalendarDays("2027-01-01", -1)).toBe("2026-12-31");
  });

  it("lists dates inclusively, and nothing when reversed", () => {
    expect(calendarDatesBetween("2026-10-31", "2026-11-02")).toEqual([
      "2026-10-31",
      "2026-11-01",
      "2026-11-02",
    ]);
    expect(calendarDatesBetween("2026-11-02", "2026-11-01")).toEqual([]);
  });

  it("resolves midnight once on each transition date", () => {
    expect(zoneMidnight("2026-03-08").toISOString()).toBe(
      "2026-03-08T05:00:00.000Z",
    );
    expect(zoneMidnight("2026-11-01").toISOString()).toBe(
      "2026-11-01T04:00:00.000Z",
    );
  });

  it("accepts only real calendar dates", () => {
    expect(isCalendarDate("2026-12-07")).toBe(true);
    expect(isCalendarDate("2028-02-29")).toBe(true);
    expect(isCalendarDate("2026-02-29")).toBe(false);
    expect(isCalendarDate("2026-2-9")).toBe(false);
    expect(isCalendarDate("2026-12-07T00:00:00Z")).toBe(false);
    expect(isCalendarDate("user@example.com")).toBe(false);
  });
});
