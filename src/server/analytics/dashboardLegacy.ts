import { type PrismaClient, RequestStatus, Role, Status } from "@prisma/client";
import { addWeeks, startOfWeek } from "date-fns";
import {
  buildLineChartData,
  generateWeekLabels,
  summariseConversations,
  summariseSupplyByCity,
  summariseUsers,
} from "../adminDataUtils";
import { coopIsLiveSql } from "../db/coopLiveness";
import type { AdminSupplyQueryRow, AdminUserRow } from "../../utils/types";
import { MIXED_ROLE_GROUP } from "./definitions";
import type { Resolved } from "./aggregates";

/**
 * The dashboard's legacy reads, as lazy query maps (SCRUM-832).
 *
 * `user.admin.getDashboardStats` and `getDashboardSeries` used to build these
 * queries inline and run them with `Promise.all`. They moved here, unchanged,
 * so the admin report export can run them inside the same
 * `readInOneTransaction` as the campaign reads, and the PDF and every CSV in
 * one download describe one snapshot. The two procedures still resolve them
 * concurrently, outside a transaction, so what the dashboard shows is
 * unchanged; `admin.db.test.ts` pins that the two routes agree.
 *
 * **Legacy definitions**: every user with an email, staff included, and
 * Sunday-start weeks in the server's timezone. The shared definitions live in
 * `definitions.ts` and `aggregates.ts`; these are kept so the seven legacy
 * CSVs a spreadsheet may be built on keep their meaning.
 *
 * Read-only by construction, like the rest of this directory:
 * `readOnlySourceRules.ts` lists this file, and the static test fails on any
 * write path in it.
 */

/** The code assumes one CarpoolSearch per user, as the rest of the app does. */
const FIRST_SEARCH = { take: 1 } as const;

/**
 * Runs every read in `queries` concurrently, outside any transaction, and
 * hands the results back under the same key. This is exactly what the two
 * dashboard procedures did with `Promise.all` before their reads became
 * maps, and in the same order.
 */
export const readConcurrently = async <
  M extends Record<string, PromiseLike<unknown>>,
>(
  queries: M,
): Promise<{ [K in keyof M]: Awaited<M[K]> }> => {
  const keys = Object.keys(queries);
  const values = await Promise.all(keys.map((key) => queries[key]));
  return Object.fromEntries(keys.map((key, index) => [key, values[index]])) as {
    [K in keyof M]: Awaited<M[K]>;
  };
};

// ---------------------------------------------------------------------------
// The date-independent snapshot behind `getDashboardStats`
// ---------------------------------------------------------------------------

/**
 * The eight reads behind the dashboard's snapshot. None selects a message
 * body, an email address, a name or a street address. The city query reads
 * `location.city` and returns it only as a group label with counts beside it.
 */
export const dashboardStatsQueries = (prisma: PrismaClient) => ({
  users: prisma.user.findMany({
    where: { email: { not: null } },
    select: {
      isOnboarded: true,
      carpoolSearches: {
        select: {
          role: true,
          status: true,
          daysWorking: true,
          carpoolId: true,
        },
        ...FIRST_SEARCH,
      },
    },
  }),
  groupCount: prisma.carpoolGroup.count({ where: MIXED_ROLE_GROUP }),
  totalConversationCount: prisma.conversation.count(),
  // Aggregated in MySQL: one row per conversation that has messages, and
  // no message row or body crosses the client boundary.
  messageCounts: prisma.message.groupBy({
    by: ["conversationId"],
    _count: { _all: true },
  }),
  requestsSent: prisma.request.count(),
  requestsAccepted: prisma.request.count({
    where: { status: RequestStatus.ACCEPTED },
  }),
  // One `CarpoolSearch` per user, so this counts distinct users.
  ridersInGroup: prisma.carpoolSearch.count({
    where: { role: Role.RIDER, carpoolId: { not: null } },
  }),
  // Grouped in MySQL, one row per distinct city, because Prisma's
  // `groupBy` cannot group by a column on a related table.
  //
  // The population is a user with an email whose search is ACTIVE, whose
  // role is DRIVER or RIDER, and **whose co-op is live**. VIEWERs are
  // about a third of production and are not demand. `LEFT JOIN location`
  // and `COALESCE` keep a search whose home location is missing or has no
  // city in the totals as `Unknown` rather than dropping it.
  //
  // `coopIsLiveSql` is the same predicate `buildCandidateWhere` applies,
  // shared so this chart and the match pool cannot disagree about who is
  // live (SCRUM-631, extended by SCRUM-699 to reject an `end_date` beyond
  // `coopYearBounds`). It is the reason the rows no longer sum to
  // `summariseUsers`' `driverAO + driverANO` and
  // `riderAO + riderANO`: those quadrants are an *onboarding* breakdown
  // of stored `status` and deliberately keep counting ended co-ops, since
  // "how many accounts are switched on" is a different question from
  // "who could be matched today". This chart answers the second, which is
  // what it is read for — it tells ops where drivers are short, and a
  // city whose riders graduated in 2024 is not a shortage.
  //
  // On production (2026-10-27) this query's own population went from
  // 1,597 rows to 466. That is not the same pair as the candidate-pool
  // figures in `coopLiveness.ts` and `CANDIDATE_LIMIT`, and the gap is
  // the join above: this one takes any user with an email, where the
  // candidate query takes `user.isOnboarded`. Quoting one as the other is
  // the mistake the `staging`-for-production note on `candidateLimit-
  // Warning` records in its own form.
  //
  // SCRUM-633 moved it again, and this chart is where that change is most
  // visible: excluding a dateless `end_date` takes the population from
  // **467 rows to 325** and open seats from **65 to 58** (measured
  // 2026-10-29). The 142 rows that leave are 138 riders and 4 drivers, and
  // **not one of them has signed in within 120 days** — the most recent
  // sign-in in that cohort is about nine months old. They were counted as
  // demand in whichever city they sit, which is exactly the "a city whose
  // riders graduated in 2024 is not a shortage" failure this chart's
  // liveness rule exists to prevent; they were escaping it only because a
  // null cannot be compared. Expect the chart to read lower after this
  // ships, and note that the drop is removed noise rather than lost data.
  //
  // `seats_avail` is what is left of the driver's seats - `reserveSeat`
  // decrements it - so the sum is open seats already, and `> 0` only
  // guards against a negative value pulling a city's total down. The
  // counts are cast to SIGNED because MySQL returns COUNT as a BigInt and
  // SUM as a Decimal, neither of which is a plain number.
  //
  // Raw SQL bypasses Prisma's field mapping: `seats_avail` is mapped,
  // `userId`, `homeLocationId`, `role` and `status` are not.
  supplyByCity: prisma.$queryRaw<
    {
      city: string;
      drivers: bigint;
      riders: bigint;
      openSeats: bigint;
    }[]
  >`
      SELECT
        LOWER(TRIM(COALESCE(l.city, ''))) AS city,
        CAST(SUM(cs.role = ${Role.DRIVER}) AS SIGNED) AS drivers,
        CAST(SUM(cs.role = ${Role.RIDER}) AS SIGNED) AS riders,
        CAST(
          SUM(CASE WHEN cs.role = ${Role.DRIVER} AND cs.seats_avail > 0
            THEN cs.seats_avail ELSE 0 END) AS SIGNED
        ) AS openSeats
      FROM carpool_search cs
      INNER JOIN user u ON u.id = cs.userId AND u.email IS NOT NULL
      LEFT JOIN location l ON l.id = cs.homeLocationId
      WHERE cs.status = ${Status.ACTIVE}
        AND cs.role IN (${Role.DRIVER}, ${Role.RIDER})
        AND ${coopIsLiveSql("cs")}
      GROUP BY LOWER(TRIM(COALESCE(l.city, '')))
    `,
});

/** The resolved {@link dashboardStatsQueries}, as the dashboard's numbers. */
export const assembleDashboardStats = (
  rows: Resolved<ReturnType<typeof dashboardStatsQueries>>,
) => {
  const userRows: AdminUserRow[] = rows.users.map((user) => {
    const search = user.carpoolSearches[0];
    return {
      isOnboarded: user.isOnboarded,
      role: search?.role ?? Role.VIEWER,
      status: search?.status ?? Status.INACTIVE,
      daysWorking: search?.daysWorking ?? "",
      carpoolId: search?.carpoolId ?? null,
    };
  });

  const { userCounts, daysFrequency, daysByWeekday, membership } =
    summariseUsers(userRows);

  const supplyRows: AdminSupplyQueryRow[] = rows.supplyByCity.map((row) => ({
    city: row.city,
    drivers: Number(row.drivers),
    riders: Number(row.riders),
    openSeats: Number(row.openSeats),
  }));

  return {
    userCounts,
    daysFrequency,
    daysByWeekday,
    supplyByCity: summariseSupplyByCity(supplyRows),
    groups: { groupCount: rows.groupCount, ...membership },
    conversations: summariseConversations(
      rows.totalConversationCount,
      rows.messageCounts.map((group) => group._count._all),
    ),
    requestFunnel: {
      requestsSent: rows.requestsSent,
      requestsAccepted: rows.requestsAccepted,
      ridersInGroup: rows.ridersInGroup,
    },
  };
};

export type DashboardStats = ReturnType<typeof assembleDashboardStats>;

// ---------------------------------------------------------------------------
// The legacy growth series behind `getDashboardSeries`
// ---------------------------------------------------------------------------

/** A legacy series window: two instants, already validated by the caller. */
export type DashboardWindow = { start: Date; end: Date };

/**
 * The window widened to whole weeks so the buckets line up with the labels,
 * then applied in the database: the x-axis follows the requested window
 * rather than always spanning every user's lifetime.
 */
const windowDates = (window: DashboardWindow) => ({
  gte: startOfWeek(window.start),
  lt: addWeeks(startOfWeek(window.end), 1),
});

/** The three reads behind the legacy growth series, over `window`. */
export const dashboardSeriesQueries = (
  prisma: PrismaClient,
  window: DashboardWindow,
) => {
  const dateCreated = windowDates(window);
  return {
    users: prisma.user.findMany({
      where: { email: { not: null }, dateCreated },
      select: { dateCreated: true },
    }),
    groups: prisma.carpoolGroup.findMany({
      where: { ...MIXED_ROLE_GROUP, dateCreated },
      select: { dateCreated: true },
    }),
    requests: prisma.request.findMany({
      where: { dateCreated },
      select: {
        dateCreated: true,
        fromUser: {
          select: {
            carpoolSearches: { select: { role: true }, ...FIRST_SEARCH },
          },
        },
      },
    }),
  };
};

/** The resolved {@link dashboardSeriesQueries}, as the legacy series. */
export const assembleDashboardSeries = (
  rows: Resolved<ReturnType<typeof dashboardSeriesQueries>>,
  window: DashboardWindow,
) => {
  const weekLabels = generateWeekLabels([window.start, window.end]);

  // The sender's role *today*: a Request row does not record the role it
  // was sent under. See `buildLineChartData`.
  const requestsByRole = (role: Role) =>
    rows.requests.filter(
      (request) =>
        (request.fromUser.carpoolSearches[0]?.role ?? Role.VIEWER) === role,
    );

  return {
    weekLabels,
    ...buildLineChartData(
      rows.users,
      rows.groups,
      rows.requests,
      requestsByRole(Role.DRIVER),
      requestsByRole(Role.RIDER),
      weekLabels,
    ),
  };
};

export type DashboardSeries = ReturnType<typeof assembleDashboardSeries>;
