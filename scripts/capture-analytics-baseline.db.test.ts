import fs from "fs";
import os from "os";
import path from "path";
import {
  Permission,
  RequestStatus,
  Role,
  Status,
  type PrismaClient,
} from "@prisma/client";
import { integrationPrisma } from "../src/testing/integrationDatabase";
import {
  COUNTED_MIXED_ROLE_GROUP,
  MIXED_ROLE_GROUP,
  SESSION_MAX_AGE_SECONDS,
} from "../src/server/analytics/definitions";
import {
  type Baseline,
  captureFileName,
  collectBaseline,
  runCapture,
  validateBaseline,
} from "./capture-analytics-baseline";

/**
 * The baseline capture's numbers against real MySQL (SCRUM-824).
 *
 * The unit suite fakes `collect`, so only this can show what the populations
 * select: that staff are excluded everywhere, that an ended co-op is search-on
 * but not live, that a driverless group or one whose only driver is staff is
 * not a carpool, that a self-request is not a request, that a one-sided
 * thread is not two-way, that a user with two sessions is counted once by the
 * newer, and that a signup at 23:30 on a Sunday lands on the Sunday and in the
 * week that began the previous Monday. Every expected number is derived from
 * the fixture by hand, in the comments beside it.
 *
 * It also checks the property the whole script exists to keep: **no fixture
 * id or email appears anywhere in the serialized output.**
 *
 * **Needs a real MySQL** and runs only through `yarn test:db`. Every table is
 * truncated before each test.
 */

const prisma = integrationPrisma();

/** Tuesday 2026-12-08 12:00 EST. The collection date is 2026-12-08. */
const NOW = new Date("2026-12-08T17:00:00.000Z");

/**
 * 14 days: the daily series is 2026-11-24 .. 2026-12-07, the weekly series
 * the two complete Monday weeks before this one, 2026-11-23 and 2026-11-30.
 * The week of 2026-12-07 is in progress and excluded.
 */
const LOOKBACK_DAYS = 14;

/** Well outside every series, for rows whose subject is not their date. */
const OLD = new Date("2026-01-15T17:00:00.000Z");

/** A co-op running on `NOW`, and one that ended long before it. */
const LIVE = {
  startDate: new Date("2026-09-01T00:00:00.000Z"),
  endDate: new Date("2027-05-01T00:00:00.000Z"),
};
const ENDED = {
  startDate: new Date("2025-01-06T00:00:00.000Z"),
  endDate: new Date("2025-06-01T00:00:00.000Z"),
};

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** The `expires` of a session last refreshed `ageMs` before `NOW`. */
const expiresForAge = (ageMs: number) =>
  new Date(NOW.getTime() - ageMs + SESSION_MAX_AGE_SECONDS * 1000);

/** Every id and email the fixture creates, to prove none reaches the output. */
const identifiers: string[] = [];

const user = async (
  key: string,
  data: {
    permission?: Permission;
    isOnboarded?: boolean;
    dateCreated?: Date;
    noEmail?: boolean;
  } = {},
) => {
  const id = `fixture-user-${key}`;
  const email = data.noEmail ? null : `${key}@fixture.example`;
  identifiers.push(id);
  if (email) identifiers.push(email);
  await prisma.user.create({
    data: {
      id,
      email,
      name: `Fixture ${key}`,
      permission: data.permission ?? Permission.USER,
      isOnboarded: data.isOnboarded ?? false,
      dateCreated: data.dateCreated ?? OLD,
    },
  });
  return id;
};

let locationIds: { home: string; company: string };

const search = async (
  userId: string,
  data: {
    role: Role;
    status?: Status;
    coop?: { startDate: Date; endDate: Date };
    carpoolId?: string;
  },
) => {
  const row = await prisma.carpoolSearch.create({
    data: {
      userId,
      role: data.role,
      status: data.status ?? Status.ACTIVE,
      ...(data.coop ?? LIVE),
      carpoolId: data.carpoolId,
      homeLocationId: locationIds.home,
      companyLocationId: locationIds.company,
      dateCreated: OLD,
    },
  });
  identifiers.push(row.id);
};

const group = async (key: string, dateCreated: Date) => {
  const id = `fixture-group-${key}`;
  identifiers.push(id);
  await prisma.carpoolGroup.create({ data: { id, dateCreated } });
  return id;
};

const request = async (
  key: string,
  fromUserId: string,
  toUserId: string,
  dateCreated: Date,
  senders: string[],
) => {
  const id = `fixture-request-${key}`;
  identifiers.push(id);
  await prisma.request.create({
    data: {
      id,
      fromUserId,
      toUserId,
      dateCreated,
      message: "fixture message body",
      status: RequestStatus.PENDING,
    },
  });
  if (senders.length > 0) {
    await conversation(key, id, senders);
  }
};

const conversation = async (
  key: string,
  requestId: string,
  senders: string[],
) => {
  const id = `fixture-conversation-${key}`;
  identifiers.push(id);
  await prisma.conversation.create({
    data: { id, requestId, dateCreated: OLD },
  });
  await prisma.message.createMany({
    data: senders.map((userId, index) => ({
      id: `fixture-message-${key}-${index}`,
      conversationId: id,
      userId,
      content: `fixture message ${key} ${index}`,
      dateCreated: OLD,
    })),
  });
  senders.forEach((_, index) =>
    identifiers.push(`fixture-message-${key}-${index}`),
  );
};

const session = async (key: string, userId: string, expires: Date) => {
  const id = `fixture-session-${key}`;
  const sessionToken = `fixture-token-${key}`;
  identifiers.push(id, sessionToken);
  await prisma.session.create({ data: { id, sessionToken, userId, expires } });
};

/**
 * The fixture. Counted users are USER with an email; everyone else is named
 * as staff or as excluded.
 */
const seed = async () => {
  identifiers.length = 0;
  const [home, company] = await Promise.all([
    prisma.location.create({ data: { city: "Boston" } }),
    prisma.location.create({ data: { city: "Cambridge" } }),
  ]);
  locationIds = { home: home.id, company: company.id };
  identifiers.push(home.id, company.id);

  // Staff. Each has a search, a session and a signup in the window, so each
  // exclusion is exercised rather than vacuous.
  const admin = await user("admin", {
    permission: Permission.ADMIN,
    isOnboarded: true,
  });
  const manager = await user("manager", {
    permission: Permission.MANAGER,
    isOnboarded: true,
    // Wed 2026-12-02 12:00 EST: inside the series, excluded as staff.
    dateCreated: new Date("2026-12-02T17:00:00.000Z"),
  });
  // No email: in no population at all, not even staff.
  await user("no-email", {
    noEmail: true,
    dateCreated: new Date("2026-12-02T17:00:00.000Z"),
  });

  // Counted users with searches.
  const d1 = await user("d1", { isOnboarded: true });
  const r1 = await user("r1", { isOnboarded: true });
  const r2 = await user("r2", { isOnboarded: true });
  const r3 = await user("r3", { isOnboarded: true });
  const r4 = await user("r4", { isOnboarded: true });
  const v1 = await user("v1", { isOnboarded: true });
  const e1 = await user("e1", { isOnboarded: true });
  const i1 = await user("i1", { isOnboarded: true });
  // Counted, never onboarded, no search.
  await user("n1");

  // Signups straddling a Boston midnight and two Monday boundaries. None of
  // these users has a search or a session.
  await user("signup-sun-2330", {
    // Sun 2026-11-29 23:30 EST: day 11-29, week of 11-23.
    dateCreated: new Date("2026-11-30T04:30:00.000Z"),
  });
  await user("signup-mon-0000", {
    // Mon 2026-11-30 00:00 EST: day 11-30, week of 11-30.
    dateCreated: new Date("2026-11-30T05:00:00.000Z"),
  });
  await user("signup-wed-2359", {
    // Wed 2026-12-02 23:59:59.999 EST: day 12-02.
    dateCreated: new Date("2026-12-03T04:59:59.999Z"),
  });
  await user("signup-thu-0000", {
    // Thu 2026-12-03 00:00 EST: day 12-03.
    dateCreated: new Date("2026-12-03T05:00:00.000Z"),
  });
  await user("signup-sun2-2330", {
    // Sun 2026-12-06 23:30 EST: day 12-06, week of 11-30.
    dateCreated: new Date("2026-12-07T04:30:00.000Z"),
  });
  await user("signup-mon2-0000", {
    // Mon 2026-12-07 00:00 EST: day 12-07, in the week in progress.
    dateCreated: new Date("2026-12-07T05:00:00.000Z"),
  });
  await user("signup-today", {
    // Tue 2026-12-08 09:00 EST: today, partial, in no series.
    dateCreated: new Date("2026-12-08T14:00:00.000Z"),
  });

  // Groups.
  // G1: a carpool. Tue 2026-12-01 10:00 EST.
  const g1 = await group("mixed", new Date("2026-12-01T15:00:00.000Z"));
  // G2: two riders and no driver. Not a carpool.
  const g2 = await group("driverless", new Date("2026-12-02T15:00:00.000Z"));
  // G3: its only driver is staff. A carpool to the dashboard, not here.
  const g3 = await group("staff-driver", new Date("2026-12-03T15:00:00.000Z"));

  await search(d1, { role: Role.DRIVER, carpoolId: g1 });
  await search(r1, { role: Role.RIDER, carpoolId: g1 });
  await search(r2, { role: Role.RIDER, carpoolId: g2 });
  await search(r3, { role: Role.RIDER, carpoolId: g2 });
  await search(admin, { role: Role.DRIVER, carpoolId: g3 });
  await search(r4, { role: Role.RIDER, carpoolId: g3 });
  await search(manager, { role: Role.RIDER });
  await search(v1, { role: Role.VIEWER });
  // Search on, but the co-op ended: not live.
  await search(e1, { role: Role.DRIVER, coop: ENDED });
  // Switched off: neither on nor live.
  await search(i1, { role: Role.RIDER, status: Status.INACTIVE });

  // Requests and their conversations.
  // Wed 12-02 12:00 EST, answered: two-way.
  await request("two-way", r1, d1, new Date("2026-12-02T17:00:00.000Z"), [
    r1,
    d1,
    r1,
  ]);
  // Fri 12-04 12:00 EST, never answered: one-sided.
  await request("one-sided", r2, d1, new Date("2026-12-04T17:00:00.000Z"), [
    r2,
    r2,
  ]);
  // A self-request: neither a request nor a conversation.
  await request("self", r3, r3, new Date("2026-12-05T17:00:00.000Z"), [r3]);
  // From staff, answered: neither.
  await request("staff", admin, r1, new Date("2026-12-03T17:00:00.000Z"), [
    admin,
    r1,
  ]);
  // Outside every series, but its conversation is current and two-way.
  await request("old", r4, d1, OLD, [r4, d1]);
  // An orphan: its request is gone. Excluded although two-way.
  await conversation("orphan", "fixture-request-deleted", [r1, r2]);

  // Sessions, one per bucket.
  await session("d1", d1, expiresForAge(2 * HOUR_MS)); // under 1 day
  await session("r1", r1, expiresForAge(3 * DAY_MS)); // 1-7
  await session("e1", e1, expiresForAge(DAY_MS)); // exactly 1 day: 1-7
  await session("r2", r2, expiresForAge(10 * DAY_MS)); // 7-14
  await session("r3", r3, expiresForAge(20 * DAY_MS)); // 14-30
  await session("v1", v1, expiresForAge(45 * DAY_MS)); // lapsed
  // Two devices: an expired one and a fresh one. Counted once, as fresh.
  await session("r4-old", r4, expiresForAge(40 * DAY_MS));
  await session("r4-new", r4, expiresForAge(12 * HOUR_MS));
  // Staff, fresh: excluded.
  await session("admin", admin, expiresForAge(HOUR_MS));
  await session("manager", manager, expiresForAge(HOUR_MS));
};

const collect = (client: PrismaClient = prisma) =>
  collectBaseline(client, NOW, {
    lookbackDays: LOOKBACK_DAYS,
    target: "local",
    missingCollectionDates: [],
  });

const zeroSeries = {
  signups: 0,
  requestsCreated: 0,
  mixedRoleGroupsCreated: 0,
};

describe("collectBaseline against MySQL", () => {
  let baseline: Baseline;

  beforeEach(async () => {
    await seed();
    baseline = await collect();
  });

  it("records the metadata and the staff it excluded", () => {
    expect(baseline.metadata).toEqual({
      schemaVersion: 1,
      definitionsVersion: 1,
      capturedAt: "2026-12-08T17:00:00.000Z",
      collectionDate: "2026-12-08",
      timezone: "America/New_York",
      weekStartsOn: "monday",
      lookbackDays: LOOKBACK_DAYS,
      target: "local",
      // The admin and the manager; the email-less row is in no population.
      staffExcludedCount: 2,
      missingCollectionDates: [],
    });
    expect(validateBaseline(baseline)).toEqual([]);
  });

  it("counts the current state with staff excluded", () => {
    expect(baseline.current).toEqual({
      // d1 r1 r2 r3 r4 v1 e1 i1 n1, plus seven signups.
      countedUsers: 16,
      // d1 r1 r2 r3 r4 v1 e1 i1.
      onboardedUsers: 8,
      // Drivers d1 and e1 (ended, still on); riders r1-r4; the manager's
      // search is staff and i1's is off.
      searchOn: { DRIVER: 2, RIDER: 4, VIEWER: 1 },
      // e1's co-op ended, so one live driver.
      liveSearch: { DRIVER: 1, RIDER: 4, VIEWER: 1 },
      // Only g1: g2 has no driver and g3's driver is staff.
      inCarpool: { DRIVER: 1, RIDER: 1, VIEWER: 0 },
      // two-way, one-sided and old. Not the self-request, the staff request
      // or the orphan.
      conversations: { withMessages: 3, twoWay: 2 },
      lastSeen: {
        under1Day: 2, // d1, r4 by its newer session
        days1To7: 2, // r1, e1 at exactly one day
        days7To14: 1, // r2
        days14To30: 1, // r3
        lapsed: 1, // v1
        beyondMaxAge: 0,
        // n1, i1 and the seven signups.
        noSession: 9,
      },
    });
  });

  it("buckets the daily series by Boston day, complete days only", () => {
    const byDate = Object.fromEntries(
      baseline.series.daily.map(({ date, ...counts }) => [date, counts]),
    );
    expect(Object.keys(byDate)).toEqual([
      "2026-11-24",
      "2026-11-25",
      "2026-11-26",
      "2026-11-27",
      "2026-11-28",
      "2026-11-29",
      "2026-11-30",
      "2026-12-01",
      "2026-12-02",
      "2026-12-03",
      "2026-12-04",
      "2026-12-05",
      "2026-12-06",
      "2026-12-07",
    ]);
    expect(byDate).toEqual({
      "2026-11-24": zeroSeries,
      "2026-11-25": zeroSeries,
      "2026-11-26": zeroSeries,
      "2026-11-27": zeroSeries,
      "2026-11-28": zeroSeries,
      "2026-11-29": { ...zeroSeries, signups: 1 },
      "2026-11-30": { ...zeroSeries, signups: 1 },
      "2026-12-01": { ...zeroSeries, mixedRoleGroupsCreated: 1 },
      // signup-wed-2359; the staff signup and the email-less one are not
      // counted. The two-way request.
      "2026-12-02": { ...zeroSeries, signups: 1, requestsCreated: 1 },
      // signup-thu-0000. The staff request and g3 are not counted.
      "2026-12-03": { ...zeroSeries, signups: 1 },
      "2026-12-04": { ...zeroSeries, requestsCreated: 1 },
      // The self-request is not counted.
      "2026-12-05": zeroSeries,
      "2026-12-06": { ...zeroSeries, signups: 1 },
      "2026-12-07": { ...zeroSeries, signups: 1 },
    });
  });

  it("buckets the weekly series by Monday-start Boston week, complete weeks only", () => {
    expect(baseline.series.weekly).toEqual([
      // signup-sun-2330: Sunday night belongs to the week that began Monday.
      { weekStart: "2026-11-23", ...zeroSeries, signups: 1 },
      {
        weekStart: "2026-11-30",
        // mon-0000, wed-2359, thu-0000, sun2-2330. Not mon2-0000: that is
        // the week in progress.
        signups: 4,
        requestsCreated: 2,
        mixedRoleGroupsCreated: 1,
      },
    ]);
  });

  it("puts no fixture id or email anywhere in the output", () => {
    const serialized = JSON.stringify(baseline);
    expect(identifiers.length).toBeGreaterThan(40);
    for (const identifier of identifiers) {
      expect(serialized).not.toContain(identifier);
    }
    expect(serialized).not.toContain("fixture");
    expect(serialized).not.toContain("@");
  });

  it("shows the staff exclusion is the only difference from the dashboard's carpool", async () => {
    // g1 and g3 to the dashboard; g1 alone once staff are excluded.
    expect(await prisma.carpoolGroup.count({ where: MIXED_ROLE_GROUP })).toBe(
      2,
    );
    expect(
      await prisma.carpoolGroup.count({ where: COUNTED_MIXED_ROLE_GROUP }),
    ).toBe(1);
  });

  it("reads the same numbers twice: nothing it does changes the database", async () => {
    expect(await collect()).toEqual(baseline);
  });
});

describe("a capture run against MySQL", () => {
  let tempRoot: string;
  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "analytics-baseline-db-"));
  });
  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("writes a valid aggregate-only file, and a second run leaves it byte-identical", async () => {
    await seed();
    const outDir = path.join(tempRoot, "captures");
    const lines: string[] = [];
    const params = {
      outDir,
      days: LOOKBACK_DAYS,
      now: NOW,
      cwd: tempRoot,
      log: (line: string) => lines.push(line),
      collect: (now: Date, missing: readonly string[]) =>
        collectBaseline(prisma, now, {
          lookbackDays: LOOKBACK_DAYS,
          target: "local",
          missingCollectionDates: missing,
        }),
    };

    const first = await runCapture(params);
    const file = path.join(
      fs.realpathSync(outDir),
      captureFileName("2026-12-08"),
    );
    expect(first.outcome).toBe("captured");
    const bytes = fs.readFileSync(file);
    expect(validateBaseline(JSON.parse(bytes.toString("utf8")))).toEqual([]);
    for (const identifier of identifiers) {
      expect(bytes.toString("utf8")).not.toContain(identifier);
    }
    // The printed summary is counts only, too.
    for (const identifier of identifiers) {
      expect(lines.join("\n")).not.toContain(identifier);
    }

    // A new row would change the numbers; the second run must not look.
    await user("late");
    const second = await runCapture(params);
    expect(second.outcome).toBe("already-captured");
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
  });
});
