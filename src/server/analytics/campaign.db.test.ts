import {
  Permission,
  Prisma,
  PrismaClient,
  RequestStatus,
  Role,
  Status,
} from "@prisma/client";
import type { Session } from "next-auth";
import {
  approvedIntegrationTarget,
  discoverTables,
  integrationPrisma,
} from "../../testing/integrationDatabase";
import type { Context } from "../router/context";
import { appRouter } from "../router/index";
import { easternDateOf, addCalendarDays } from "./easternCalendar";
import { collectBaseline } from "../../../scripts/capture-analytics-baseline";
import {
  collectCampaignExport,
  collectCampaignSeries,
  type CampaignSeries,
} from "./campaign";

/**
 * The campaign series and export against real MySQL (SCRUM-829).
 *
 * `campaign.test.ts` proves the arithmetic with no rows. Only this can show
 * what the populations select: that staff, a no-email user, a self-request,
 * a staff request, a staff reply and an orphan conversation are all left
 * out; that an instant either side of the 2026-11-01 fall-back lands on the
 * right Boston day and Monday week; and that a cumulative total does not
 * depend on the range it is read in. Every expected number is derived from
 * the fixture by hand, beside it.
 *
 * It also checks, against the real database, that the export **changes
 * nothing**: every table is byte-for-byte the same afterwards, and every
 * statement the export sent was a read.
 *
 * **Needs a real MySQL** and runs only through `yarn test:db`. Every table is
 * truncated before each test.
 */

const prisma = integrationPrisma();

/** Tuesday 2026-11-10 12:00 EST. */
const NOW = new Date("2026-11-10T17:00:00.000Z");

/** Mon 2026-10-26 to Sun 2026-11-08: two whole weeks, the first holding the fall-back. */
const RANGE = { startDate: "2026-10-26", endDate: "2026-11-08" };

/** Well before every range. */
const OLD = new Date("2026-01-15T17:00:00.000Z");

const at = (iso: string) => new Date(iso);

let home: string;
let company: string;

const user = (
  id: string,
  dateCreated: Date,
  options: { permission?: Permission; noEmail?: boolean } = {},
) =>
  prisma.user.create({
    data: {
      id,
      email: options.noEmail ? null : `${id}@fixture.example`,
      permission: options.permission ?? Permission.USER,
      isOnboarded: true,
      dateCreated,
    },
  });

const profile = (
  userId: string,
  role: Role,
  dateCreated: Date,
  carpoolId?: string,
) =>
  prisma.carpoolSearch.create({
    data: {
      userId,
      role,
      status: Status.ACTIVE,
      homeLocationId: home,
      companyLocationId: company,
      carpoolId,
      dateCreated,
    },
  });

const request = (
  id: string,
  fromUserId: string,
  toUserId: string,
  dateCreated: Date,
) =>
  prisma.request.create({
    data: {
      id,
      fromUserId,
      toUserId,
      dateCreated,
      message: "fixture",
      status: RequestStatus.PENDING,
    },
  });

const thread = async (
  requestId: string,
  messages: [userId: string, dateCreated: Date][],
) => {
  const conversation = await prisma.conversation.create({
    data: { requestId, dateCreated: OLD },
  });
  await prisma.message.createMany({
    data: messages.map(([userId, dateCreated], index) => ({
      conversationId: conversation.id,
      userId,
      dateCreated,
      content: `fixture ${requestId} ${index}`,
    })),
  });
};

const seed = async () => {
  const [h, c] = await Promise.all([
    prisma.location.create({ data: { city: "Boston" } }),
    prisma.location.create({ data: { city: "Cambridge" } }),
  ]);
  home = h.id;
  company = c.id;

  // ---- Users ---------------------------------------------------------------
  // Excluded everywhere: staff inside the range, and a user with no email.
  await user("admin", at("2026-10-27T17:00:00.000Z"), {
    permission: Permission.ADMIN,
  });
  await user("manager", OLD, { permission: Permission.MANAGER });
  await user("no-email", at("2026-10-28T17:00:00.000Z"), { noEmail: true });

  // Before the range: the starting offset. early, d1, r1, s1 -> 4.
  await user("early", at("2026-09-15T17:00:00.000Z"));
  await user("d1", OLD);
  await user("r1", OLD);
  await user("s1", OLD);

  // Inside the range, around the fall-back on Sunday 2026-11-01.
  // Sat 2026-10-31 23:59 EDT -> day 10-31.
  await user("sat-late", at("2026-11-01T03:59:00.000Z"));
  // Sun 2026-11-01 01:30 EDT, the first 01:30 -> day 11-01.
  await user("sun-first-0130", at("2026-11-01T05:30:00.000Z"));
  // Sun 2026-11-01 01:30 EST, the repeated 01:30 -> still day 11-01.
  await user("sun-second-0130", at("2026-11-01T06:30:00.000Z"));
  // Sun 2026-11-01 23:30 EST -> day 11-01, week of 10-26 (a 25-hour day).
  await user("sun-late", at("2026-11-02T04:30:00.000Z"));
  // Mon 2026-11-02 00:00 EST -> day 11-02, week of 11-02.
  await user("mon-midnight", at("2026-11-02T05:00:00.000Z"));
  // After the range ends and before NOW: in no count below.
  await user("after-range", at("2026-11-09T17:00:00.000Z"));

  // ---- Groups and profiles -------------------------------------------------
  // g1: a counted driver and rider -> counted, created Thu 10-29.
  // g2: its only driver is staff -> not a carpool under the shared rule.
  await prisma.carpoolGroup.create({
    data: { id: "g1", dateCreated: at("2026-10-29T17:00:00.000Z") },
  });
  await prisma.carpoolGroup.create({
    data: { id: "g2", dateCreated: at("2026-10-30T17:00:00.000Z") },
  });
  // Profiles: d1 before the range (offset 1); r1 on 10-27, s1 on 11-03.
  // The admin's profile on 10-28 is staff and excluded.
  await profile("d1", Role.DRIVER, OLD, "g1");
  await profile("r1", Role.RIDER, at("2026-10-27T16:00:00.000Z"), "g1");
  await profile("s1", Role.RIDER, at("2026-11-03T17:00:00.000Z"), "g2");
  await profile("admin", Role.DRIVER, at("2026-10-28T17:00:00.000Z"), "g2");

  // ---- Requests and messages -----------------------------------------------
  // Counted, before the range: offset 1 request, 1 message.
  await request("req-early", "early", "d1", at("2026-09-20T17:00:00.000Z"));
  await thread("req-early", [["early", at("2026-09-21T17:00:00.000Z")]]);

  // Counted, Sun 11-01 01:30 EDT. Its thread: r1 at 01:00 EST (day 11-01),
  // d1 at 23:30 EST (still day 11-01), and a staff reply that is excluded.
  await request("req-1", "r1", "d1", at("2026-11-01T05:30:00.000Z"));
  await thread("req-1", [
    ["r1", at("2026-11-01T06:00:00.000Z")],
    ["d1", at("2026-11-02T04:30:00.000Z")],
    ["admin", at("2026-11-02T12:00:00.000Z")],
  ]);

  // Counted, Mon 11-02 00:00 EST, with one message on Fri 11-06.
  await request("req-5", "d1", "r1", at("2026-11-02T05:00:00.000Z"));
  await thread("req-5", [["d1", at("2026-11-06T17:00:00.000Z")]]);

  // Excluded: a self-request and a request to staff, each with a message.
  await request("req-self", "s1", "s1", at("2026-11-03T17:00:00.000Z"));
  await thread("req-self", [["s1", at("2026-11-03T18:00:00.000Z")]]);
  await request("req-staff", "r1", "admin", at("2026-11-04T17:00:00.000Z"));
  await thread("req-staff", [["r1", at("2026-11-04T18:00:00.000Z")]]);

  // Excluded: an orphan conversation, whose request no longer exists.
  await thread("req-gone", [["r1", at("2026-11-05T17:00:00.000Z")]]);
};

beforeEach(seed);

const week = (series: CampaignSeries, weekStart: string) =>
  series.weekly.find((point) => point.weekStart === weekStart)!;

const day = (series: CampaignSeries, date: string) =>
  series.daily.find((point) => point.date === date)!;

describe("the campaign series against MySQL", () => {
  it("counts each metric per Boston day and Monday week, staff and strays excluded", async () => {
    const series = await collectCampaignSeries(prisma, RANGE, NOW);

    expect(series.weekly.map((point) => point.weekStart)).toEqual([
      "2026-10-26",
      "2026-11-02",
    ]);
    expect(week(series, "2026-10-26")).toMatchObject({
      daysInRange: 7,
      complete: true,
      counts: {
        // sat-late, both 01:30s and sun-late.
        signups: 4,
        // r1 on 10-27.
        profilesCreated: 1,
        // req-1.
        requestsCreated: 1,
        // g1; g2's driver is staff.
        mixedRoleGroupsCreated: 1,
        // r1's and d1's messages in req-1; the staff reply is not counted.
        messagesSent: 2,
      },
      cumulative: {
        signups: 8,
        profilesCreated: 2,
        requestsCreated: 2,
        mixedRoleGroupsCreated: 1,
        messagesSent: 3,
      },
    });
    expect(week(series, "2026-11-02")).toMatchObject({
      counts: {
        signups: 1,
        profilesCreated: 1,
        requestsCreated: 1,
        mixedRoleGroupsCreated: 0,
        messagesSent: 1,
      },
      cumulative: {
        signups: 9,
        profilesCreated: 3,
        requestsCreated: 3,
        mixedRoleGroupsCreated: 1,
        messagesSent: 4,
      },
    });
  });

  it("puts both 01:30s of the fall-back, and 23:30 that night, on Sunday 11-01", async () => {
    const series = await collectCampaignSeries(prisma, RANGE, NOW);

    expect(day(series, "2026-10-31").counts.signups).toBe(1);
    expect(day(series, "2026-11-01").counts.signups).toBe(3);
    expect(day(series, "2026-11-02").counts.signups).toBe(1);
    expect(day(series, "2026-11-01").counts.messagesSent).toBe(2);
    expect(day(series, "2026-11-01").counts.requestsCreated).toBe(1);
    expect(day(series, "2026-11-02").counts.requestsCreated).toBe(1);
  });

  it("gives a week and a day the same cumulative total in every range", async () => {
    const ranges = [
      RANGE,
      { startDate: "2026-11-02", endDate: "2026-11-08" },
      { startDate: "2026-11-04", endDate: "2026-11-08" },
      { startDate: "2026-09-01", endDate: "2026-11-08" },
    ];
    const all = await Promise.all(
      ranges.map((range) => collectCampaignSeries(prisma, range, NOW)),
    );

    const weekTotals = all.map(
      (series) => week(series, "2026-11-02").cumulative,
    );
    const dayTotals = all.map((series) => day(series, "2026-11-06").cumulative);
    for (const totals of [...weekTotals, ...dayTotals]) {
      expect(totals).toEqual(weekTotals[0]);
    }
    expect(weekTotals[0].signups).toBe(9);
  });

  it("reads the same current state as the daily baseline", async () => {
    const exported = await collectCampaignExport(prisma, RANGE, NOW);
    const baseline = await collectBaseline(prisma, NOW, {
      lookbackDays: 14,
      target: "local",
      missingCollectionDates: [],
    });

    expect(exported.current).toEqual(baseline.current);
    expect(exported.metadata.staffExcludedCount).toBe(
      baseline.metadata.staffExcludedCount,
    );
    expect(exported.metadata.staffExcludedCount).toBe(2);
    // req-1 has two counted senders; req-early and req-5 have one each.
    expect(exported.current.conversations).toEqual({
      withMessages: 3,
      twoWay: 1,
    });
    // The baseline's three series agree with the export's for the same days.
    for (const point of baseline.series.daily) {
      const match = exported.series.daily.find((d) => d.date === point.date);
      if (!match) continue;
      expect(match.counts.signups).toBe(point.signups);
      expect(match.counts.requestsCreated).toBe(point.requestsCreated);
      expect(match.counts.mixedRoleGroupsCreated).toBe(
        point.mixedRoleGroupsCreated,
      );
    }
  });
});

/** Every row of every table, as JSON, to compare before and after. */
const snapshotAllTables = async (): Promise<string> => {
  const tables = await discoverTables(prisma);
  const contents: Record<string, unknown> = {};
  for (const table of tables) {
    // Table names come from information_schema and are checked by the
    // harness's own pattern before it hands them out; this is test code.
    contents[table] = await prisma.$queryRawUnsafe(
      `SELECT * FROM \`${table}\` ORDER BY 1`,
    );
  }
  return JSON.stringify(contents, (_key, value) =>
    typeof value === "bigint" ? `${value}n` : value,
  );
};

describe("the campaign export is read-only", () => {
  it("leaves every row of every table exactly as it was", async () => {
    const before = await snapshotAllTables();

    await collectCampaignExport(prisma, RANGE, NOW);
    await collectCampaignSeries(prisma, RANGE, NOW);

    expect(await snapshotAllTables()).toBe(before);
  });

  it("sends the database nothing but reads, inside one transaction", async () => {
    const statements: string[] = [];
    const logged = new PrismaClient({
      datasources: { db: { url: approvedIntegrationTarget().url } },
      log: [{ emit: "event", level: "query" }],
    });
    logged.$on("query", (event: Prisma.QueryEvent) => {
      statements.push(event.query.trim());
    });

    try {
      await collectCampaignExport(logged, RANGE, NOW);
    } finally {
      await logged.$disconnect();
    }

    const reads = statements.filter((sql) => /^SELECT\b/i.test(sql));
    const control = statements.filter((sql) =>
      /^(BEGIN|COMMIT|ROLLBACK)\b/i.test(sql),
    );
    expect(reads.length).toBeGreaterThanOrEqual(18);
    // Nothing else at all: no INSERT, UPDATE, DELETE, DDL or SET.
    expect(
      statements.filter(
        (sql) => !reads.includes(sql) && !control.includes(sql),
      ),
    ).toEqual([]);
    // One transaction around all of it.
    expect(control.filter((sql) => /^BEGIN/i.test(sql))).toHaveLength(1);
    // And never the two tables SCRUM-636 keeps out of reach.
    expect(statements.join("\n")).not.toMatch(
      /carpool_pairing|message_contact/,
    );
  });

  it("returns counts and dates, and no fixture id or email", async () => {
    const exported = await collectCampaignExport(prisma, RANGE, NOW);
    const text = JSON.stringify(exported);
    for (const id of ["early", "d1", "r1", "s1", "admin", "g1", "req-1"]) {
      expect(text).not.toContain(`"${id}"`);
      expect(text).not.toContain(`${id}@fixture.example`);
    }
  });
});

const sessionFor = (permission: Permission): Session => ({
  expires: new Date(Date.now() + 60_000).toISOString(),
  user: {
    id: "caller",
    isOnboarded: true,
    tutorialCompleted: true,
    permission,
  },
});

const callerFor = (session: Session | null) =>
  appRouter.createCaller({
    req: undefined,
    res: undefined,
    session,
    prisma,
    sesClient: { send: jest.fn() },
  } as unknown as Context);

describe("the campaign procedures against MySQL", () => {
  // The procedures read the real clock, so the range ends today.
  const today = () => easternDateOf(new Date());
  const lastWeek = () => ({
    startDate: addCalendarDays(today(), -6),
    endDate: today(),
  });

  it.each([Permission.ADMIN, Permission.MANAGER])(
    "serves the series and the export to %s",
    async (permission) => {
      const caller = callerFor(sessionFor(permission));
      const series = await caller.user.admin.getCampaignSeries(lastWeek());
      const exported = await caller.user.admin.getCampaignExport(lastWeek());

      expect(series.daily).toHaveLength(7);
      expect(exported.series).toEqual(series);
      expect(exported.current.countedUsers).toBe(10);
    },
  );

  it.each(["getCampaignSeries", "getCampaignExport"] as const)(
    "refuses %s to a USER and to an anonymous caller",
    async (procedure) => {
      await expect(
        callerFor(sessionFor(Permission.USER)).user.admin[procedure](
          lastWeek(),
        ),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await expect(
        callerFor(null).user.admin[procedure](lastWeek()),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    },
  );

  it.each([
    ["reversed", { startDate: "2026-11-08", endDate: "2026-11-01" }],
    ["367 days", { startDate: "2025-11-01", endDate: "2026-11-02" }],
    ["in the future", { startDate: "2026-11-01", endDate: "2099-01-01" }],
    ["not dates", { startDate: "yesterday", endDate: "today" }],
  ])("refuses a %s range with BAD_REQUEST", async (_label, range) => {
    await expect(
      callerFor(sessionFor(Permission.ADMIN)).user.admin.getCampaignExport(
        range,
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});
