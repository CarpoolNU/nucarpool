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
import { addCalendarDays, easternDateOf } from "./easternCalendar";
import { collectCampaignExport } from "./campaign";
import { collectReportDataset, legacyWindowFor } from "./reportDataset";

/**
 * The admin report's dataset against real MySQL (SCRUM-832).
 *
 * The PDF and every CSV in an export are built from `getReportDataset`, so
 * its three parts must be exactly what the dashboard's own procedures return
 * for the same data: the legacy snapshot equal to `getDashboardStats`, the
 * legacy series equal to `getDashboardSeries` over the same window, and the
 * campaign part equal to `getCampaignExport`. That is what keeps an export's
 * numbers from drifting away from the screen they describe.
 *
 * It also checks the dataset **changes nothing** and is read in **one**
 * transaction, the property the whole export rests on.
 *
 * **Needs a real MySQL** and runs only through `yarn test:db`. Every table is
 * truncated before each test.
 */

const prisma = integrationPrisma();

/** Tuesday 2026-11-10 12:00 EST. */
const NOW = new Date("2026-11-10T17:00:00.000Z");
const RANGE = { startDate: "2026-10-26", endDate: "2026-11-08" };
const OLD = new Date("2026-01-15T17:00:00.000Z");
const at = (iso: string) => new Date(iso);

const seed = async () => {
  const [boston, cambridge, office] = await Promise.all([
    prisma.location.create({ data: { city: "Boston" } }),
    prisma.location.create({ data: { city: "Cambridge" } }),
    prisma.location.create({ data: { city: "Waltham" } }),
  ]);

  const user = (
    id: string,
    dateCreated: Date,
    permission: Permission = Permission.USER,
  ) =>
    prisma.user.create({
      data: {
        id,
        email: `${id}@fixture.example`,
        permission,
        isOnboarded: id !== "r2",
        dateCreated,
      },
    });

  await user("admin", at("2026-10-27T17:00:00.000Z"), Permission.ADMIN);
  await user("d1", OLD);
  await user("r1", at("2026-10-28T17:00:00.000Z"));
  await user("r2", at("2026-11-03T17:00:00.000Z"));
  await user("v1", at("2026-11-04T17:00:00.000Z"));

  await prisma.carpoolGroup.create({
    data: { id: "g1", dateCreated: at("2026-10-29T17:00:00.000Z") },
  });

  // Co-op dates around the real clock, because `getDashboardStats`'s city
  // query judges liveness against today rather than against `NOW`.
  const today = new Date();
  const coop = {
    startDate: new Date(today.getTime() - 30 * 86_400_000),
    endDate: new Date(today.getTime() + 60 * 86_400_000),
  };
  const profile = (
    userId: string,
    role: Role,
    homeLocationId: string,
    carpoolId?: string,
  ) =>
    prisma.carpoolSearch.create({
      data: {
        userId,
        role,
        status: Status.ACTIVE,
        homeLocationId,
        companyLocationId: office.id,
        carpoolId,
        daysWorking: "0,1,1,1,1,1,0",
        seatsAvail: role === Role.DRIVER ? 3 : 0,
        dateCreated: OLD,
        ...coop,
      },
    });
  await profile("d1", Role.DRIVER, boston.id, "g1");
  await profile("r1", Role.RIDER, boston.id, "g1");
  await profile("r2", Role.RIDER, cambridge.id);
  await profile("v1", Role.VIEWER, cambridge.id);

  const request = (
    id: string,
    from: string,
    to: string,
    status: RequestStatus,
  ) =>
    prisma.request.create({
      data: {
        id,
        fromUserId: from,
        toUserId: to,
        message: "fixture",
        status,
        dateCreated: at("2026-11-02T17:00:00.000Z"),
      },
    });
  await request("req-1", "r1", "d1", RequestStatus.ACCEPTED);
  await request("req-2", "r2", "d1", RequestStatus.PENDING);

  const conversation = await prisma.conversation.create({
    data: { requestId: "req-1", dateCreated: OLD },
  });
  await prisma.message.createMany({
    data: [
      ["r1", "2026-11-02T18:00:00.000Z"],
      ["d1", "2026-11-03T18:00:00.000Z"],
    ].map(([userId, dateCreated], index) => ({
      conversationId: conversation.id,
      userId,
      dateCreated: at(dateCreated),
      content: `fixture ${index}`,
    })),
  });
};

beforeEach(seed);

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

describe("the report dataset equals the dashboard's own procedures", () => {
  it("holds getDashboardStats, getDashboardSeries and getCampaignExport exactly", async () => {
    const caller = callerFor(sessionFor(Permission.ADMIN));

    const dataset = await collectReportDataset(prisma, RANGE, true, NOW);

    expect(dataset.legacyStats).toEqual(
      await caller.user.admin.getDashboardStats(),
    );
    expect(dataset.legacySeries).toEqual(
      await caller.user.admin.getDashboardSeries(legacyWindowFor(RANGE)),
    );
    expect(dataset.campaign).toEqual(
      await collectCampaignExport(prisma, RANGE, NOW),
    );
    expect(dataset.collectedAt).toBe(NOW.toISOString());
    expect(dataset.campaign.metadata.capturedAt).toBe(dataset.collectedAt);
  });

  it("reads non-trivial numbers from the fixture, so the equality is not vacuous", async () => {
    const dataset = await collectReportDataset(prisma, RANGE, true, NOW);

    expect(dataset.legacyStats.requestFunnel).toEqual({
      requestsSent: 2,
      requestsAccepted: 1,
      ridersInGroup: 1,
    });
    expect(dataset.legacyStats.groups.groupCount).toBe(1);
    expect(dataset.legacyStats.conversations.totalConversationCount).toBe(1);
    expect(dataset.legacyStats.supplyByCity.map((row) => row.city)).toEqual(
      expect.arrayContaining(["Boston", "Cambridge"]),
    );
    expect(dataset.campaign.current.countedUsers).toBe(4);
    expect(dataset.campaign.metadata.staffExcludedCount).toBe(1);
    expect(dataset.legacySeries?.weekLabels.length).toBeGreaterThan(0);
  });

  it("leaves the legacy series out when asked to, and nothing else", async () => {
    const withSeries = await collectReportDataset(prisma, RANGE, true, NOW);
    const without = await collectReportDataset(prisma, RANGE, false, NOW);

    expect(without.legacySeries).toBeNull();
    expect(without.legacyStats).toEqual(withSeries.legacyStats);
    expect(without.campaign).toEqual(withSeries.campaign);
  });
});

describe("the report dataset is read-only and one snapshot", () => {
  it("leaves every row of every table exactly as it was", async () => {
    const before = await snapshotAllTables();

    await collectReportDataset(prisma, RANGE, true, NOW);
    await collectReportDataset(prisma, RANGE, false, NOW);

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
      await collectReportDataset(logged, RANGE, true, NOW);
    } finally {
      await logged.$disconnect();
    }

    const reads = statements.filter((sql) => /^SELECT\b/i.test(sql));
    const control = statements.filter((sql) =>
      /^(BEGIN|COMMIT|ROLLBACK)\b/i.test(sql),
    );
    // The campaign export's reads plus the legacy snapshot and series.
    expect(reads.length).toBeGreaterThanOrEqual(18 + 8 + 3);
    expect(
      statements.filter(
        (sql) => !reads.includes(sql) && !control.includes(sql),
      ),
    ).toEqual([]);
    expect(control.filter((sql) => /^BEGIN/i.test(sql))).toHaveLength(1);
    expect(statements.join("\n")).not.toMatch(
      /carpool_pairing|message_contact/,
    );
  });

  it("returns aggregates, and no fixture id or email", async () => {
    const text = JSON.stringify(
      await collectReportDataset(prisma, RANGE, true, NOW),
    );
    for (const id of ["d1", "r1", "r2", "v1", "admin", "g1", "req-1"]) {
      expect(text).not.toContain(`"${id}"`);
      expect(text).not.toContain(`${id}@fixture.example`);
    }
  });
});

describe("getReportDataset against MySQL", () => {
  const today = () => easternDateOf(new Date());
  const lastWeek = () => ({
    startDate: addCalendarDays(today(), -6),
    endDate: today(),
  });

  it.each([Permission.ADMIN, Permission.MANAGER])(
    "serves the dataset to %s",
    async (permission) => {
      const caller = callerFor(sessionFor(permission));
      const dataset = await caller.user.admin.getReportDataset({
        range: lastWeek(),
        legacySeries: true,
      });

      expect(dataset.campaign.series.daily).toHaveLength(7);
      expect(dataset.legacyStats).toEqual(
        await caller.user.admin.getDashboardStats(),
      );
    },
  );

  it("refuses a USER and an anonymous caller", async () => {
    const input = { range: lastWeek(), legacySeries: true };
    await expect(
      callerFor(sessionFor(Permission.USER)).user.admin.getReportDataset(input),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(
      callerFor(null).user.admin.getReportDataset(input),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("refuses a range the campaign export would refuse", async () => {
    await expect(
      callerFor(sessionFor(Permission.ADMIN)).user.admin.getReportDataset({
        range: { startDate: "2025-11-01", endDate: "2026-11-02" },
        legacySeries: true,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});
