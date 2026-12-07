import fs from "fs";
import path from "path";
import { Permission, Role, Status } from "@prisma/client";
import {
  COUNTED_USER,
  countedUserSql,
  LAST_SEEN_BUCKETS,
  lastSeenClass,
  liveSearchSql,
  MIXED_ROLE_GROUP,
  SESSION_MAX_AGE_SECONDS,
  STAFF_PERMISSIONS,
  STAFF_USER,
} from "./definitions";

/**
 * The pure halves of the shared analytics definitions. What the populations
 * select against real rows is `scripts/capture-analytics-baseline.db.test.ts`;
 * this pins the arithmetic and the shapes a reader would otherwise have to
 * take on trust.
 */

const NOW = new Date("2026-12-07T17:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_AGE_MS = SESSION_MAX_AGE_SECONDS * 1000;

/** The `expires` a session refreshed `ageMs` before `NOW` carries. */
const expiresForAge = (ageMs: number) =>
  new Date(NOW.getTime() - ageMs + MAX_AGE_MS);

describe("lastSeenClass", () => {
  it.each([
    [0, "under1Day"],
    [DAY_MS - 1, "under1Day"],
    // Lower edges are inclusive: exactly one day old is not "under a day".
    [DAY_MS, "days1To7"],
    [7 * DAY_MS - 1, "days1To7"],
    [7 * DAY_MS, "days7To14"],
    [14 * DAY_MS - 1, "days7To14"],
    [14 * DAY_MS, "days14To30"],
    [30 * DAY_MS - 1, "days14To30"],
    // Exactly maxAge old means `expires` is now: expired, so lapsed.
    [30 * DAY_MS, "lapsed"],
    [400 * DAY_MS, "lapsed"],
  ])("puts an age of %d ms in %s", (ageMs, expected) => {
    expect(lastSeenClass(expiresForAge(ageMs), NOW)).toBe(expected);
  });

  it("reports an expiry later than maxAge allows instead of calling it recent", () => {
    // NextAuth never writes this; it means the constant and the config drifted.
    expect(lastSeenClass(expiresForAge(-1), NOW)).toBe("beyondMaxAge");
  });

  it("uses a 30-day lifetime, NextAuth's default, while authOptions sets none", () => {
    expect(SESSION_MAX_AGE_SECONDS).toBe(2_592_000);

    // Read as text rather than imported: importing the route validates the
    // whole server environment. The day `authOptions` sets a lifetime of its
    // own, this fails, and the constant has to be wired to it rather than
    // left as a copy of a default that no longer applies.
    const authOptionsSource = fs.readFileSync(
      path.join(__dirname, "../../pages/api/auth/[...nextauth].ts"),
      "utf8",
    );
    expect(authOptionsSource).not.toMatch(/\bmaxAge\b|\bsession\s*:\s*\{/);
  });

  it("has contiguous buckets from zero to the session lifetime", () => {
    expect(LAST_SEEN_BUCKETS[0].fromDays).toBe(0);
    for (let i = 1; i < LAST_SEEN_BUCKETS.length; i++) {
      expect(LAST_SEEN_BUCKETS[i].fromDays).toBe(
        LAST_SEEN_BUCKETS[i - 1].toDays,
      );
    }
    expect(
      LAST_SEEN_BUCKETS[LAST_SEEN_BUCKETS.length - 1].toDays * DAY_MS,
    ).toBe(MAX_AGE_MS);
  });
});

describe("the staff exclusion", () => {
  it("counts USER only, and calls every other permission staff", () => {
    expect(COUNTED_USER).toEqual({
      email: { not: null },
      permission: Permission.USER,
    });
    expect(STAFF_USER).toEqual({
      email: { not: null },
      permission: { not: Permission.USER },
    });
    // Every permission is either counted or staff, and none is both.
    expect(
      Object.values(Permission).filter((p) => p !== Permission.USER),
    ).toEqual([...STAFF_PERMISSIONS]);
  });

  it("binds the permission in SQL rather than splicing it", () => {
    const sql = countedUserSql("u");
    expect(sql.sql).toBe("(u.email IS NOT NULL AND u.permission = ?)");
    expect(sql.values).toEqual([Permission.USER]);
  });
});

describe("liveSearchSql", () => {
  it("is search-on plus the shared liveness rule, with every value bound", () => {
    const sql = liveSearchSql("cs", NOW);
    expect(sql.sql).toBe(
      "(cs.status = ? AND ((cs.end_date >= ?) AND (cs.end_date < ?)))",
    );
    expect(sql.values[0]).toBe(Status.ACTIVE);
    expect(sql.values[1]).toBe("2026-12-07");
  });
});

describe("MIXED_ROLE_GROUP", () => {
  it("is the dashboard's definition, unchanged by the move", () => {
    expect(MIXED_ROLE_GROUP).toEqual({
      AND: [
        { carpoolSearches: { some: { role: Role.DRIVER } } },
        { carpoolSearches: { some: { role: Role.RIDER } } },
      ],
    });
  });
});
