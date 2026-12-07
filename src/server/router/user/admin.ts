import { adminRouter, router } from "../createRouter";
import { z } from "zod";
import {
  Permission,
  ReportStatus,
  RequestStatus,
  Role,
  Status,
} from "@prisma/client";
import { TRPCError } from "@trpc/server";
import { addWeeks, startOfWeek } from "date-fns";
import {
  buildLineChartData,
  generateWeekLabels,
  MAX_DASHBOARD_WEEKS,
  summariseConversations,
  summariseSupplyByCity,
  summariseUsers,
  weeksSpanned,
} from "../../adminDataUtils";
import { AdminSupplyQueryRow, AdminUserRow } from "../../../utils/types";
import { AdminAuditAction, writeAuditLog } from "../../adminAuditLog";
import { parseConversationSnapshot } from "../../reportSnapshot";
import { coopIsLiveSql } from "../../db/coopLiveness";
// "A carpool" for dashboard purposes, shared with the analytics baseline so the
// two cannot disagree about what one is (SCRUM-824).
import { MIXED_ROLE_GROUP } from "../../analytics/definitions";
import {
  campaignRangeProblem,
  collectCampaignExport,
  collectCampaignSeries,
} from "../../analytics/campaign";

/** How many rows one `getAuditLog` page carries. Static — there is no
 * client-supplied `limit`, unlike `getReports`, because nothing needs a
 * different size; "Load more" is how an admin reaches further back. */
const AUDIT_LOG_PAGE_SIZE = 500;

/**
 * The input `getAuditLog` accepts. All optional, so the bare call reads the
 * newest page of every action.
 *
 * **Why paging and a filter exist at all** (SCRUM-807): Community moderation
 * audits every queue page a moderator loads, which spec §13.3 asks for —
 * access is recorded, not merely allowed. A busy moderation day therefore
 * writes far more rows than every other admin action put together, and with
 * a single 500-row page an older permission change or report resolution
 * dropped out of reach. Recording less was the other way out, and it was
 * rejected: it would make the audit trail answer fewer questions in order to
 * make one page easier to read.
 *
 * `action` is validated against `AdminAuditAction`, so a filter can only name
 * an action this build writes. `direction` is declared for the reason
 * `getReportsInput` gives: tRPC's `useInfiniteQuery` adds it to every page's
 * input, and `.strict()` would otherwise reject the very first request.
 */
const getAuditLogInput = z
  .object({
    action: z
      .enum(
        Object.values(AdminAuditAction) as [
          AdminAuditAction,
          ...AdminAuditAction[],
        ],
      )
      .optional(),
    cursor: z.string().optional(),
    direction: z.enum(["forward", "backward"]).optional(),
  })
  .strict()
  .optional();

/**
 * The default and maximum number of reports one `getReports` page carries.
 * The worst case is 500 reports each carrying a full 50-message snapshot, a
 * few megabytes.
 *
 * `getReports` pages with a cursor rather than returning the whole queue, so
 * a script filing OPEN reports against every user it can see makes the queue
 * longer instead of pushing genuinely unresolved reports past the newest 500
 * and out of what an admin could ever see; the per-reporter rate limit in
 * `reports.ts` is what keeps the flood itself from being free.
 */
const REPORT_QUEUE_PAGE_SIZE = 500;

/**
 * The input `getReports` accepts. All optional, so the existing bare call
 * (`getReports()`) keeps working: `status` defaults to OPEN, matching the
 * queue an admin actually needs to act on, and `null` is the explicit way to
 * ask for every status instead. `cursor`/`limit` follow `messages.conversation`
 * and `getReports`'s own `dateCreated, id` ordering below.
 *
 * `direction` is not something any caller writes, and the resolver never reads
 * it. It is declared because tRPC's `useInfiniteQuery` client adds it to the
 * input of every infinite query it sends - `getClientArgs` merges
 * `direction: "forward"` in on the very first page, before a cursor exists -
 * and nothing between there and here strips it. Under `.strict()`, omitting it
 * would make the report queue fail to load for every admin with a BAD_REQUEST
 * (`Unrecognized key: "direction"`), which the UI can only show as "we could
 * not load the reports".
 *
 * Declaring it beats dropping `.strict()`, which is load-bearing here for the
 * reason the router README gives: unknown keys are rejected rather than
 * silently ignored, so a field cannot creep back into the resolver. Paging is
 * forward-only - the component sets no `getPreviousPageParam` - so
 * `"backward"` is accepted and ignored rather than being a second code path.
 */
const getReportsInput = z
  .object({
    status: z.nativeEnum(ReportStatus).nullable().optional(),
    cursor: z.string().optional(),
    limit: z.number().int().min(1).max(REPORT_QUEUE_PAGE_SIZE).optional(),
    direction: z.enum(["forward", "backward"]).optional(),
  })
  .strict()
  .optional();

/**
 * Admin dashboard queries. `adminRouter` already restricts these to ADMIN and
 * MANAGER; `updateUserPermission` additionally requires MANAGER.
 *
 * This router is shaped around one rule: the browser gets aggregates, not
 * tables. Selecting `content` anywhere here would transfer the full text of
 * every private message on the platform to an admin's browser just to draw a
 * line chart, and a client-side date slider over that data would filter what
 * is already fetched without reducing it — narrowing the window would not cut
 * the read.
 *
 * What that means for the read profile:
 *
 * - Message rows never leave MySQL. `getDashboardStats` aggregates them with
 *   `groupBy`, returning one row per conversation rather than one per message,
 *   and `content` is not selected anywhere in this file.
 * - The line-chart series are bounded by the requested date range, pushed into
 *   the `where` clause, and select `dateCreated` plus at most one enum.
 * - The user table is read once per query with a handful of narrow columns,
 *   through a nested `select`, rather than a second `findMany` plus an O(n^2)
 *   `.find()` join.
 *
 * Two aggregations still finish in Node rather than in SQL, deliberately: the
 * weekly bucketing (a Sunday-start week boundary needs a raw query, and the
 * `null` gap logic is shared with the chart) and the days-working frequency
 * (`daysWorking` is a comma-separated bitmask string). Both run over projections
 * that are already narrow, and both emit O(weeks) or O(1) numbers on the wire.
 */

/** The code assumes one CarpoolSearch per user, as the rest of the app does. */
const FIRST_SEARCH = { take: 1 } as const;

/** Reported when a dashboard window runs backwards. */
export const DASHBOARD_WINDOW_ORDER_MESSAGE =
  "End date cannot be before the start date";

/** Reported when a dashboard window is too wide to chart. Names the ceiling. */
export const DASHBOARD_WINDOW_SPAN_MESSAGE = `Date range cannot span more than ${MAX_DASHBOARD_WEEKS} weeks`;

/** What `resolveReport` is refused with when `reportId` names no report. */
export const REPORT_NOT_FOUND_MESSAGE = "Report not found.";

/**
 * What `resolveReport` is refused with when the report is no longer `OPEN` —
 * already resolved, whether by this admin or by another one racing it.
 */
export const REPORT_ALREADY_RESOLVED_MESSAGE =
  "This report has already been resolved.";

/** The only two statuses `resolveReport` may transition a report to. */
const resolveReportInput = z
  .object({
    reportId: z.string().min(1),
    status: z.enum([ReportStatus.REVIEWED, ReportStatus.DISMISSED]),
  })
  .strict();

/**
 * The window `getDashboardSeries` accepts.
 *
 * A bare `z.object({ start: z.date(), end: z.date() })` leaves two holes,
 * both closed below.
 *
 * The serious one is the span. The handler turns the window into one array
 * element per week *before* any database work — `generateWeekLabels` computes
 * the week count from the two dates and loops — so the iteration count comes
 * straight from client input with no relation to how much data exists.
 * `superjson` carries a `Date` intact and JavaScript dates run to roughly
 * ±271,821 years, so a single request can ask for ~2.84e7 allocations —
 * measured, that exhausts a 2 GB heap in about eleven seconds. It is not a slow
 * query: the loop runs in-process before any I/O, so the process dies and takes
 * every other request the instance was serving with it. An admin mistyping a
 * year is enough; the input does not have to be hostile.
 *
 * The quieter one is ordering. `generateWeekLabels` takes `Math.min`/`Math.max`
 * internally so it accepts a reversed pair, but the `where` clause below is
 * built from the same two dates and is *not* order-insensitive: reversed, it
 * asks for `gte: <later>, lt: <earlier>` and matches nothing. The result is a
 * chart with axis labels and flat zero series — indistinguishable from a
 * genuinely quiet window, and reported as success.
 *
 * Bounded at the schema rather than inside `generateWeekLabels` so the caller
 * is told what was wrong; clamping downstream would draw a chart for a window
 * nobody asked for. This is also where every comparable input in the codebase
 * is bounded — `limit` in `messages.conversation`, `points` in
 * `mapbox.getDirections`, `contentLength` in `getPresignedUrl`.
 */
const dashboardWindow = z
  .object({ start: z.date(), end: z.date() })
  .strict()
  .superRefine((data, ctx) => {
    // Strict inversion only, matching `isReversedCoopRange`: a window whose
    // ends fall in the same week is a legitimate one-bucket chart.
    if (data.end.getTime() < data.start.getTime()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["end"],
        message: DASHBOARD_WINDOW_ORDER_MESSAGE,
      });
      // A span computed from a reversed window is negative and meaningless;
      // reporting it too would bury the issue the admin can act on.
      return;
    }

    // `Number.isFinite` first, and not merely for tidiness: `weeksSpanned`
    // returns NaN within six days of the `Date` minimum, where `startOfWeek`
    // walks back past the representable range. `NaN > MAX_DASHBOARD_WEEKS` is
    // false, so a bare ceiling comparison would admit the single widest window
    // that exists — measured at ~2.84e7 weeks, which exhausts a 2 GB heap in
    // about eleven seconds.
    const weeks = weeksSpanned(data.start, data.end);
    if (!Number.isFinite(weeks) || weeks > MAX_DASHBOARD_WEEKS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["end"],
        message: DASHBOARD_WINDOW_SPAN_MESSAGE,
      });
    }
  });

/**
 * The range `getCampaignSeries` and `getCampaignExport` accept: two Boston
 * calendar dates, both inclusive (SCRUM-829).
 *
 * Plain `YYYY-MM-DD` strings rather than `Date`s, because the range *is* a
 * pair of Boston days and an instant would make the client choose a zone.
 * Bounded here, before any query, for the reason `dashboardWindow` gives:
 * the span decides how much the handler allocates, so it cannot be left to
 * the client. At most `MAX_LOOKBACK_DAYS` days, in order, and ending no
 * later than today in America/New_York.
 */
const campaignRange = z
  .object({ startDate: z.string(), endDate: z.string() })
  .strict()
  .superRefine((data, ctx) => {
    const problem = campaignRangeProblem(data, new Date());
    if (problem !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endDate"],
        message: problem,
      });
    }
  });

export const adminDataRouter = router({
  /**
   * The user list behind `UserManagement`. Deliberately only what that screen
   * needs: `UserManagement` is the only consumer, so this carries just id,
   * email and permission — role, status, schedule and group membership live
   * in the dashboard's own aggregate queries instead.
   */
  getAllUsers: adminRouter.query(async ({ ctx }) => {
    return ctx.prisma.user.findMany({
      where: {
        email: {
          not: null,
        },
      },
      select: {
        id: true,
        email: true,
        permission: true,
        // Whether `setUserToViewer` may be offered for a row turns on the
        // user's role and on whether they are in a carpool group. Read here
        // with the list rather than per selection: the screen already holds
        // every user, and a second query per click would be a privileged read
        // for something this one can carry for free.
        //
        // `FIRST_SEARCH` is the one-search-per-user assumption the rest of the
        // codebase makes, and a nested select rather than a second `findMany`
        // keeps this to one query — the property `getAllUsers`'s own test
        // pins down.
        carpoolSearches: {
          ...FIRST_SEARCH,
          select: { role: true, carpoolId: true },
        },
      },
    });
  }),

  /**
   * Bounds for the dashboard's date slider, as `MIN`/`MAX` aggregates per table.
   * Returns `null` when there is nothing to plot.
   */
  getDateRange: adminRouter.query(async ({ ctx }) => {
    const bounds = {
      _min: { dateCreated: true },
      _max: { dateCreated: true },
    } as const;

    const [users, groups, requests] = await Promise.all([
      ctx.prisma.user.aggregate({ where: { email: { not: null } }, ...bounds }),
      ctx.prisma.carpoolGroup.aggregate({ where: MIXED_ROLE_GROUP, ...bounds }),
      ctx.prisma.request.aggregate(bounds),
    ]);

    const present = (dates: (Date | null)[]): Date[] =>
      dates.filter((date): date is Date => date !== null);

    const minDates = present([
      users._min.dateCreated,
      groups._min.dateCreated,
      requests._min.dateCreated,
    ]);
    const maxDates = present([
      users._max.dateCreated,
      groups._max.dateCreated,
      requests._max.dateCreated,
    ]);

    if (minDates.length === 0 || maxDates.length === 0) {
      return { minDate: null, maxDate: null };
    }

    return {
      minDate: new Date(Math.min(...minDates.map((date) => date.getTime()))),
      maxDate: new Date(Math.max(...maxDates.map((date) => date.getTime()))),
    };
  }),

  /**
   * Cumulative weekly counts for the growth chart, over the requested window.
   *
   * The window is widened to whole weeks so the buckets line up with the labels,
   * then applied in the database: the x-axis follows the requested window
   * rather than always spanning every user's lifetime, so a narrower
   * selection reads fewer rows.
   */
  getDashboardSeries: adminRouter
    .input(dashboardWindow)
    .query(async ({ ctx, input }) => {
      const weekLabels = generateWeekLabels([input.start, input.end]);
      const dateCreated = {
        gte: startOfWeek(input.start),
        lt: addWeeks(startOfWeek(input.end), 1),
      };

      const [users, groups, requests] = await Promise.all([
        ctx.prisma.user.findMany({
          where: { email: { not: null }, dateCreated },
          select: { dateCreated: true },
        }),
        ctx.prisma.carpoolGroup.findMany({
          where: { ...MIXED_ROLE_GROUP, dateCreated },
          select: { dateCreated: true },
        }),
        ctx.prisma.request.findMany({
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
      ]);

      // The sender's role *today*: a Request row does not record the role it
      // was sent under. See `buildLineChartData`.
      const requestsByRole = (role: Role) =>
        requests.filter(
          (request) =>
            (request.fromUser.carpoolSearches[0]?.role ?? Role.VIEWER) === role,
        );

      return {
        weekLabels,
        ...buildLineChartData(
          users,
          groups,
          requests,
          requestsByRole(Role.DRIVER),
          requestsByRole(Role.RIDER),
          weekLabels,
        ),
      };
    }),

  /**
   * The growth chart's series on the shared campaign definitions
   * (SCRUM-829): staff excluded, Monday-start weeks in America/New_York, and
   * cumulative totals that count from the beginning rather than from the
   * left edge of the range. Five series, daily and weekly, and nothing else.
   *
   * Read-only, through `src/server/analytics/campaign.ts`, which runs the
   * same reads the daily baseline does. The server reads one timestamp per
   * row it counts and no id, email or text; only counts reach the browser.
   *
   * `getDashboardSeries` above is kept, unchanged, for the legacy
   * `line_chart` CSV in the export, so a spreadsheet built on that file keeps
   * working.
   */
  getCampaignSeries: adminRouter
    .input(campaignRange)
    .query(({ ctx, input }) =>
      collectCampaignSeries(ctx.prisma, input, new Date()),
    ),

  /**
   * The campaign files in the dashboard export: the series above plus the
   * current-state snapshot the daily baseline records, read in one
   * transaction so every number in them is as of `metadata.capturedAt`.
   *
   * Aggregates only: counts, Boston dates, a version and an ISO timestamp.
   * Never reads the past-pairing or message-contact records (SCRUM-636).
   */
  getCampaignExport: adminRouter
    .input(campaignRange)
    .query(({ ctx, input }) =>
      collectCampaignExport(ctx.prisma, input, new Date()),
    ),

  /**
   * The dashboard's date-independent aggregates: the user-counts matrix, the
   * days-working frequency, the drivers and riders available on each weekday,
   * carpool membership, conversation statistics and the
   * request funnel.
   *
   * Roughly thirty numbers plus one row per city on the wire, from eight database
   * queries, none of which selects a message body, an email address, a name or
   * a street address. The city query reads `location.city` and returns it only
   * as a group label with counts beside it.
   *
   * **`requestFunnel` is a snapshot of now, not a history.** A `Request` row and
   * its group are erased when a pair parts, so the counts describe current
   * pairings and a weekly series of them would silently shrink. The third stage
   * counts riders only, because one accepted request joins a rider to a group
   * whose driver has no request of their own; see `RequestFunnel`.
   */
  getDashboardStats: adminRouter.query(async ({ ctx }) => {
    const [
      users,
      groupCount,
      totalConversationCount,
      messageCounts,
      requestsSent,
      requestsAccepted,
      ridersInGroup,
      supplyByCity,
    ] = await Promise.all([
      ctx.prisma.user.findMany({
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
      ctx.prisma.carpoolGroup.count({ where: MIXED_ROLE_GROUP }),
      ctx.prisma.conversation.count(),
      // Aggregated in MySQL: one row per conversation that has messages, and
      // no message row or body crosses the client boundary.
      ctx.prisma.message.groupBy({
        by: ["conversationId"],
        _count: { _all: true },
      }),
      ctx.prisma.request.count(),
      ctx.prisma.request.count({
        where: { status: RequestStatus.ACCEPTED },
      }),
      // One `CarpoolSearch` per user, so this counts distinct users.
      ctx.prisma.carpoolSearch.count({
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
      ctx.prisma.$queryRaw<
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
    ]);

    const rows: AdminUserRow[] = users.map((user) => {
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
      summariseUsers(rows);

    const supplyRows: AdminSupplyQueryRow[] = supplyByCity.map((row) => ({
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
      groups: { groupCount, ...membership },
      conversations: summariseConversations(
        totalConversationCount,
        messageCounts.map((group) => group._count._all),
      ),
      requestFunnel: { requestsSent, requestsAccepted, ridersInGroup },
    };
  }),

  updateUserPermission: adminRouter
    .input(
      z.object({
        userId: z.string(),
        permission: z.nativeEnum(Permission),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // A bare `Error` here would reach the client as an opaque 500 rather
      // than a refusal the UI can report, so these throw `TRPCError`.
      const permission = ctx.session.user?.permission;
      if (permission !== "MANAGER") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Unauthorized access.",
        });
      }
      if (input.userId === ctx.session.user?.id) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Cannot change own permission.",
        });
      }

      // The audit log names an actor, and `ctx.session.user.id` is optional
      // only in its type (a session predating some field's introduction) —
      // `isAdmin` middleware already guarantees a session exists here, so a
      // missing id means something is unexpectedly wrong rather than that
      // this caller lacks permission, hence UNAUTHORIZED rather than FORBIDDEN.
      const actorId = ctx.session.user?.id;
      if (!actorId) {
        throw new TRPCError({ code: "UNAUTHORIZED" });
      }

      // A `userId` naming nobody is a manager's typo or a stale row in the
      // table they clicked from, not a fault. Without this check it would run
      // straight into `tx.user.update`, where Prisma throws `P2025` for a
      // record it cannot find — not a `TRPCError` — leaving the same masked
      // 500 the FORBIDDEN checks above exist to avoid, with the manager told
      // nothing about which part went wrong.
      //
      // Outside the transaction deliberately: it is a read, it commits
      // nothing, and failing before the transaction opens keeps the atomic
      // section to the two writes that genuinely belong together.
      const target = await ctx.prisma.user.findUnique({
        where: { id: input.userId },
        select: { id: true },
      });

      if (!target) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "User not found.",
        });
      }

      // One transaction so the permission change and its audit entry either
      // both land or neither does — a permission change must never happen
      // without a corresponding record.
      return ctx.prisma.$transaction(async (tx) => {
        const updated = await tx.user.update({
          where: {
            id: input.userId,
          },
          data: {
            permission: input.permission,
          },
        });

        await writeAuditLog(tx, {
          actorId,
          action: AdminAuditAction.UPDATE_USER_PERMISSION,
          targetId: input.userId,
          metadata: { permission: input.permission },
        });

        return updated;
      });
    }),

  /**
   * Drops a user's `CarpoolSearch.role` to `VIEWER`, which removes them from
   * matching: `candidateSearch` never offers a VIEWER to anyone and never
   * offers anyone to a VIEWER, so no new exclusion logic is needed to take
   * someone out of circulation.
   *
   * **This is not a suspension, and must not be described as one.** `user.edit`
   * writes `role` straight from the profile form, so the target can set
   * themselves back to RIDER or DRIVER as soon as they notice. That was a
   * deliberate product decision on SCRUM-679 — the alternative needs a column
   * to lock against and so a migration and a Deploy Request. SCRUM-619 tracks
   * the locked version. Treat this as an admin correction tool with an audit
   * trail, not as enforcement.
   *
   * One-way, hence no `role` in the input. Promoting someone back from here
   * would write a row `user.edit` would never accept: a VIEWER is exempt from
   * the schedule and address requirements, so an admin-made DRIVER could have
   * neither. Restoring a role belongs to the form that validates it, and since
   * nothing is locked, the user can do it themselves.
   *
   * MANAGER rather than plain admin, matching `updateUserPermission` and
   * SCRUM-619's note that a mutation removing someone's reach should sit
   * behind the stricter of the two gates. The cost is real and was accepted:
   * an ADMIN can read the report queue but cannot act on it here.
   */
  setUserToViewer: adminRouter
    .input(z.object({ userId: z.string() }).strict())
    .mutation(async ({ ctx, input }) => {
      const permission = ctx.session.user?.permission;
      if (permission !== "MANAGER") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Unauthorized access.",
        });
      }
      if (input.userId === ctx.session.user?.id) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Cannot change your own role.",
        });
      }

      // As in `updateUserPermission`: `isAdmin` already guarantees a session,
      // so a missing id is something unexpectedly wrong rather than a caller
      // who lacks permission.
      const actorId = ctx.session.user?.id;
      if (!actorId) {
        throw new TRPCError({ code: "UNAUTHORIZED" });
      }

      // `userId` is unique on `CarpoolSearch`, so this is the user's only
      // search — the invariant the rest of the codebase relies on, enforced by
      // a real MySQL index rather than assumed.
      //
      // Outside the transaction deliberately, matching `updateUserPermission`:
      // it commits nothing, and failing before the transaction opens keeps the
      // atomic section to the two writes that belong together.
      const search = await ctx.prisma.carpoolSearch.findUnique({
        where: { userId: input.userId },
        select: { id: true, role: true, carpoolId: true },
      });

      if (!search) {
        throw new TRPCError({
          code: "NOT_FOUND",
          // Covers both "no such user" and "never onboarded" without the
          // second read it would take to tell them apart. Neither is
          // actionable differently, and both already read as VIEWER through
          // `user.me`'s default, so there is genuinely nothing to change.
          message: "This user has no carpool search to change.",
        });
      }

      // `user.edit` refuses every role change while the user is in a group,
      // and this must refuse the same ones rather than offer an admin a way
      // around it. Turning a group's only DRIVER into a VIEWER is the state
      // nothing recovers from: `requireGroupDriver` then throws FORBIDDEN for
      // every member, so nobody can remove anybody or dissolve the group, and
      // the riders' shared preferences — read through the driver's own search
      // — vanish. The long comment at the guard in `user.ts` has the detail.
      if (search.carpoolId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "This user is in a carpool group. The group must be left or " +
            "dissolved before their role can be changed.",
        });
      }

      // Refused rather than treated as a no-op success. The write would be
      // harmless, but the audit row would not: it would record a manager
      // changing a role that was already what it is, and the log is the one
      // place this feature leaves evidence.
      if (search.role === Role.VIEWER) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "This user is already a viewer.",
        });
      }

      return ctx.prisma.$transaction(async (tx) => {
        // A conditional raw UPDATE rather than a Prisma `update`, for the
        // reason `user.edit` gives where it does the same thing: the group
        // check above is a read, so on its own it is only a guess about the
        // moment of the write — the target can accept a group invitation in
        // between. Re-asserting `carpoolId IS NULL` in the statement is what
        // makes the guard hold, and InnoDB gives a raw UPDATE a current read
        // where a transaction's snapshot read would happily win a race it
        // should lose.
        const claimed = await tx.$executeRaw`
          UPDATE carpool_search
          SET role = ${Role.VIEWER}, date_modified = NOW(3)
          WHERE id = ${search.id} AND carpoolId IS NULL
        `;

        if (claimed === 0) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "This user joined a carpool group while the change was in " +
              "progress. Reload the user list and try again.",
          });
        }

        await writeAuditLog(tx, {
          actorId,
          action: AdminAuditAction.SET_USER_TO_VIEWER,
          targetId: input.userId,
          metadata: { role: Role.VIEWER, previousRole: search.role },
        });

        return { id: search.id, role: Role.VIEWER };
      });
    }),

  /**
   * The audit log's list view. Most recent first, cursor-paged, and
   * optionally narrowed to one action; `getAuditLogInput` says why both are
   * needed.
   *
   * Ordered by `(dateCreated, id)`, not `dateCreated` alone, for the reason
   * `getReports` gives: rows written in one request can share a timestamp —
   * a moderation `identify` writes two — and a cursor over a non-total order
   * can skip or repeat a row across pages.
   *
   * **No index serves the action filter.** The table is indexed on `actorId`
   * and `targetId` only, so a filtered page is a scan of `admin_audit_log`
   * and a sort, as the unfiltered page already was. That is acceptable at an
   * admin page's request rate and the table's size; an index on
   * `(action, dateCreated)` is a schema change this ticket does not make.
   *
   * Returns raw ids; the client resolves them to emails through
   * `getAllUsers`, which it already fetches for `UserManagement`, rather than
   * this procedure denormalizing an email onto every row.
   *
   * **`targetId` is not always a user**, which is why each row also carries
   * `targetUserId`. `resolveReport` writes a report id, and the person an
   * admin's decision concerned is that report's reported user — an id the
   * client cannot reach, since the only other query it holds is
   * `getAllUsers`. Resolving it here is what lets the Target column name a
   * person on every row instead of printing a cuid.
   *
   * The reported user is read as two columns, deliberately not by reusing
   * `getReports`: that query carries a full conversation snapshot per report,
   * and nothing about naming a user needs message text. One `findMany` over
   * the page's report ids, so the query count does not grow with the number
   * of resolution rows.
   */
  getAuditLog: adminRouter
    .input(getAuditLogInput)
    .query(async ({ ctx, input }) => {
      // One extra row, to learn whether another page exists without a count.
      const rows = await ctx.prisma.adminAuditLog.findMany({
        where: input?.action ? { action: input.action } : undefined,
        orderBy: [{ dateCreated: "desc" }, { id: "desc" }],
        take: AUDIT_LOG_PAGE_SIZE + 1,
        ...(input?.cursor
          ? { cursor: { id: input.cursor }, skip: 1 }
          : undefined),
      });

      const hasMore = rows.length > AUDIT_LOG_PAGE_SIZE;
      const entries = hasMore ? rows.slice(0, AUDIT_LOG_PAGE_SIZE) : rows;

      const reportIds = [
        ...new Set(
          entries
            .filter((entry) => entry.action === AdminAuditAction.RESOLVE_REPORT)
            .map((entry) => entry.targetId),
        ),
      ];

      // `in: []` is a statement with no possible match, so a page with no
      // resolution rows asks nothing.
      const reportedUserByReport = new Map<string, string>(
        reportIds.length === 0
          ? []
          : (
              await ctx.prisma.report.findMany({
                where: { id: { in: reportIds } },
                select: { id: true, reportedUserId: true },
              })
            ).map((report) => [report.id, report.reportedUserId]),
      );

      return {
        entries: entries.map((entry) => ({
          ...entry,
          /*
           * `null` for a row whose target is a user already — the client reads
           * `targetId` for those — and for a report id with no surviving row,
           * which the Target column renders differently from a user it cannot
           * name.
           */
          targetUserId: reportedUserByReport.get(entry.targetId) ?? null,
        })),
        nextCursor: hasMore ? entries[entries.length - 1].id : null,
      };
    }),

  /**
   * The report queue. Most recent first, cursor-paged. Resolving a report is
   * `resolveReport` below.
   *
   * **This is the one admin read that returns message text**, and it is the
   * exception the header's rule allows for. A snapshot is a copy of a thread
   * that one of its two parties chose to submit for review, made when they
   * filed the report. Nothing here reads the `message` table.
   *
   * Like `getAuditLog`, it returns raw user ids, and the client resolves them
   * through `getAllUsers`. The snapshot is parsed here, so the client gets
   * typed messages rather than a JSON string.
   *
   * **Defaults to OPEN.** An admin working the queue wants what still needs
   * review; a reviewed or dismissed report competing for the same page pushes
   * that further away for no reason. Pass `status: null` for every status,
   * or a specific one to look at what was already resolved.
   *
   * Ordered by `(dateCreated, id)`, not `dateCreated` alone, for the same
   * reason as `messages.conversation`: two reports filed in the same request
   * can share a timestamp, and a cursor over a non-total order can skip or
   * repeat a row across pages.
   *
   * **Each row carries `reportsAboutUser`**, how many reports concern the same
   * `reportedUserId`. Without it the queue is a flat list of rows and a
   * repeat offender reads as several unrelated reports: recency is the only
   * thing the ordering surfaces, and repetition — the other signal that
   * should escalate a report — was invisible unless an admin read the whole
   * queue and remembered names.
   *
   * **The count is scoped to the status being viewed**, and `countedStatus`
   * says which that was so the client can label it rather than leaving the
   * reader to guess. "Three open reports about this person" and "three
   * reports ever, two already dismissed" call for different things from an
   * admin, so a number without its scope is worse than no number. Viewing
   * `All` counts every status, which is the same statement with a wider
   * scope.
   *
   * It is deliberately only a count. Naming the other reporters, or carrying
   * any of their text, would hand each admin a second copy of content the
   * queue already shows one row at a time — and the point here is to rank the
   * queue, not to widen what one read discloses.
   */
  getReports: adminRouter
    .input(getReportsInput)
    .query(async ({ ctx, input }) => {
      // `??` would coalesce `null` (explicitly "every status") into OPEN along
      // with `undefined` (the field omitted) - the two have to read as
      // different requests, so only `undefined` falls through to the default.
      const status =
        input?.status === undefined ? ReportStatus.OPEN : input.status;
      const limit = input?.limit ?? REPORT_QUEUE_PAGE_SIZE;

      // One extra row, to learn whether another page exists without a second
      // round trip or a `count` over the whole queue.
      const rows = await ctx.prisma.report.findMany({
        where: status === null ? undefined : { status },
        orderBy: [{ dateCreated: "desc" }, { id: "desc" }],
        take: limit + 1,
        ...(input?.cursor
          ? { cursor: { id: input.cursor }, skip: 1 }
          : undefined),
        select: {
          id: true,
          reporterId: true,
          reportedUserId: true,
          reason: true,
          message: true,
          requestId: true,
          conversationSnapshot: true,
          status: true,
          dateCreated: true,
        },
      });

      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;

      // One `GROUP BY` over the reported users *on this page*, not over the
      // whole table: the `in` bounds the scan the way the page bounds the
      // read, while each group still counts every report about that user and
      // not merely the ones that fit on the page. An empty page needs no
      // query at all — `in: []` is a statement with no possible match.
      //
      // A plain aggregate, so `relationMode = "prisma"` has nothing to do
      // here: there is no relation to traverse and no join to emulate.
      const reportedUserIds = [...new Set(page.map((r) => r.reportedUserId))];
      const countsByUser = new Map<string, number>(
        reportedUserIds.length === 0
          ? []
          : (
              await ctx.prisma.report.groupBy({
                by: ["reportedUserId"],
                where: {
                  reportedUserId: { in: reportedUserIds },
                  // The same slice the page is showing, so the number beside
                  // a row and the rows an admin can reach by paging are
                  // answers to one question. `countedStatus` below reports
                  // which slice that was.
                  ...(status === null ? undefined : { status }),
                },
                _count: { _all: true },
              })
            ).map((group) => [group.reportedUserId, group._count._all]),
      );

      return {
        reports: page.map(({ conversationSnapshot, ...row }) => ({
          ...row,
          conversationSnapshot: parseConversationSnapshot(conversationSnapshot),
          // The row itself is always in its own group, so the floor is 1 and
          // the `?? 1` is for a report deleted between the two queries rather
          // than for a missing group.
          reportsAboutUser: countsByUser.get(row.reportedUserId) ?? 1,
        })),
        nextCursor: hasMore ? page[page.length - 1].id : null,
        /** Which statuses `reportsAboutUser` counted. `null` is every one. */
        countedStatus: status,
      };
    }),

  /**
   * Transitions a `Report` out of `OPEN`. This matters beyond the admin view:
   * the duplicate-report guard in `reports.ts` is keyed on `OPEN`, so until a
   * report resolves, a user's first report against someone is also their
   * last.
   *
   * The `WHERE … AND status = 'OPEN'` check and the write are one
   * `$executeRaw` statement rather than a `findFirst` followed by `update`,
   * for the reason `claimRequestNotification` in `email.ts` documents:
   * `relationMode = "prisma"` makes a filtered `updateMany` read matching ids
   * and then update by id, so two admins racing to resolve the same report
   * would both see a match and the second write would silently overwrite the
   * first with no error. A single `UPDATE` is atomic in InnoDB, so only one
   * of two concurrent calls can ever affect a row.
   *
   * The write and its audit entry are one transaction, matching
   * `updateUserPermission`: a report can never end up resolved with no
   * corresponding `AdminAuditLog` row.
   */
  resolveReport: adminRouter
    .input(resolveReportInput)
    .mutation(async ({ ctx, input }) => {
      const actorId = ctx.session.user?.id;
      if (!actorId) {
        throw new TRPCError({ code: "UNAUTHORIZED" });
      }

      return ctx.prisma.$transaction(async (tx) => {
        const changed = await tx.$executeRaw`
          UPDATE \`report\` SET \`status\` = ${input.status}
          WHERE \`id\` = ${input.reportId} AND \`status\` = ${ReportStatus.OPEN}
        `;

        if (changed !== 1) {
          // Either the id names no report, or it is no longer OPEN. A second
          // read tells the caller which, rather than one message covering
          // both.
          const existing = await tx.report.findUnique({
            where: { id: input.reportId },
            select: { id: true },
          });
          throw new TRPCError({
            code: existing ? "CONFLICT" : "NOT_FOUND",
            message: existing
              ? REPORT_ALREADY_RESOLVED_MESSAGE
              : REPORT_NOT_FOUND_MESSAGE,
          });
        }

        await writeAuditLog(tx, {
          actorId,
          action: AdminAuditAction.RESOLVE_REPORT,
          targetId: input.reportId,
          metadata: { status: input.status },
        });

        return { id: input.reportId, status: input.status };
      });
    }),
});
