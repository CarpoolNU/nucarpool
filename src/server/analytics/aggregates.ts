import { Prisma, type PrismaClient, Role } from "@prisma/client";
import {
  easternDay,
  easternWeek,
  type EasternInterval,
} from "./easternCalendar";
import {
  COUNTED_MESSAGES_FROM_SQL,
  COUNTED_MIXED_ROLE_GROUP,
  COUNTED_PROFILE,
  COUNTED_REQUESTS_FROM_SQL,
  COUNTED_USER,
  countedUserSql,
  IN_A_CARPOOL,
  lastSeenClass,
  type LastSeenClass,
  liveSearchSql,
  ONBOARDED_USER,
  SEARCH_ON,
  STAFF_USER,
  TWO_WAY_MIN_DISTINCT_SENDERS,
} from "./definitions";

/**
 * The analytics reads, shared by every reader (SCRUM-829).
 *
 * These began inside `scripts/capture-analytics-baseline.ts` (SCRUM-824).
 * They live here so the admin dashboard's campaign series and export run the
 * very queries the daily baseline runs, rather than a second copy that could
 * drift from it. The script imports them back, so its captures are unchanged.
 *
 * **Read-only by construction.** Every builder below returns *lazy* Prisma
 * queries (`count`, `findMany`, `groupBy`, parameterised `SELECT`s) and
 * nothing here runs one by itself; {@link readInOneTransaction} runs a set of
 * them. A static test fails the suite if a write method, a raw execute or a
 * write statement appears in this file.
 *
 * **Two tables are never read**, for the reason `definitions.ts` gives
 * (SCRUM-636): the past-pairing record and the message-contact record.
 *
 * **Aggregates only leave the server.** A series query returns one timestamp
 * per row, which this module reduces to counts before anything is returned. No
 * query selects an id, an email or any free-text column into its result.
 */

/** A year and a day: the widest window any series here reads. */
export const MAX_LOOKBACK_DAYS = 366;

// ---------------------------------------------------------------------------
// Reading a set of queries as one snapshot
// ---------------------------------------------------------------------------

/** A named set of lazy Prisma reads. */
export type QueryMap = Record<string, Prisma.PrismaPromise<unknown>>;

/** What each read in a {@link QueryMap} resolves to, under the same name. */
export type Resolved<M extends QueryMap> = { [K in keyof M]: Awaited<M[K]> };

/**
 * Runs every read in `groups` in one batched `$transaction`, and hands the
 * results back under the same group and key.
 *
 * One transaction is what makes the numbers agree with each other. Under
 * InnoDB's default isolation, REPEATABLE READ, every statement in the
 * transaction reads the snapshot taken at its first read, so a request
 * accepted mid-export cannot appear in one total and not another. That is the
 * "where supported" in the plan: a server configured for READ COMMITTED gives
 * each statement its own snapshot, and nothing here can detect that without a
 * further read. MySQL 8 and PlanetScale both default to REPEATABLE READ.
 *
 * A batch of reads is still only reads. Prisma opens the transaction itself;
 * nothing here can issue a statement other than the reads it is given.
 */
export const readInOneTransaction = async <G extends Record<string, QueryMap>>(
  prisma: PrismaClient,
  groups: G,
): Promise<{ [K in keyof G]: Resolved<G[K]> }> => {
  const entries = Object.entries(groups).flatMap(([group, queries]) =>
    Object.entries(queries).map(([key, query]) => ({ group, key, query })),
  );
  const results = await prisma.$transaction(
    entries.map((entry) => entry.query),
  );

  const out: Record<string, Record<string, unknown>> = {};
  for (const group of Object.keys(groups)) out[group] = {};
  entries.forEach((entry, index) => {
    out[entry.group][entry.key] = results[index];
  });
  return out as { [K in keyof G]: Resolved<G[K]> };
};

// ---------------------------------------------------------------------------
// Series: what was created, and when
// ---------------------------------------------------------------------------

/**
 * The creation-dated metrics. Each counts rows of one table, over the
 * population `definitions.ts` gives it, by the row's `dateCreated`.
 *
 * `signups` and `profilesCreated` are complete histories: no code path
 * removes a user or a profile. The other three count **surviving** rows, so a
 * past period can read lower later; each definition says why.
 */
export const SERIES_METRICS = [
  "signups",
  "profilesCreated",
  "requestsCreated",
  "mixedRoleGroupsCreated",
  "messagesSent",
] as const;

export type SeriesMetric = (typeof SERIES_METRICS)[number];

/**
 * A half-open range of instants, `gte` inclusive and `lt` exclusive. `gte`
 * may be left out to mean "since the beginning", which is how a cumulative
 * total's starting offset is read.
 */
export type SeriesRange = { gte?: Date; lt: Date };

const signupsIn = (range: SeriesRange): Prisma.UserWhereInput => ({
  AND: [COUNTED_USER, { dateCreated: range }],
});

const profilesIn = (range: SeriesRange): Prisma.CarpoolSearchWhereInput => ({
  AND: [COUNTED_PROFILE, { dateCreated: range }],
});

const groupsIn = (range: SeriesRange): Prisma.CarpoolGroupWhereInput => ({
  AND: [COUNTED_MIXED_ROLE_GROUP, { dateCreated: range }],
});

/** The counted requests created in `range`, as `FROM … WHERE …`. */
const requestRowsIn = (range: SeriesRange): Prisma.Sql =>
  range.gte
    ? Prisma.sql`${COUNTED_REQUESTS_FROM_SQL}
        AND r.dateCreated >= ${range.gte}
        AND r.dateCreated < ${range.lt}`
    : Prisma.sql`${COUNTED_REQUESTS_FROM_SQL}
        AND r.dateCreated < ${range.lt}`;

/** The counted messages sent in `range`, as `FROM … WHERE …`. */
const messageRowsIn = (range: SeriesRange): Prisma.Sql =>
  range.gte
    ? Prisma.sql`${COUNTED_MESSAGES_FROM_SQL}
        AND m.dateCreated >= ${range.gte}
        AND m.dateCreated < ${range.lt}`
    : Prisma.sql`${COUNTED_MESSAGES_FROM_SQL}
        AND m.dateCreated < ${range.lt}`;

type DatedRow = { dateCreated: Date };

/**
 * One `dateCreated` per row created in `range`, for each metric. Lazy: these
 * run only when passed to {@link readInOneTransaction}, so a reader may take
 * just the ones it needs.
 */
export const seriesInstantQueries = (
  prisma: PrismaClient,
  range: SeriesRange,
) => ({
  signups: prisma.user.findMany({
    where: signupsIn(range),
    select: { dateCreated: true },
  }),
  profilesCreated: prisma.carpoolSearch.findMany({
    where: profilesIn(range),
    select: { dateCreated: true },
  }),
  requestsCreated: prisma.$queryRaw<DatedRow[]>`
    SELECT r.dateCreated AS dateCreated ${requestRowsIn(range)}
  `,
  mixedRoleGroupsCreated: prisma.carpoolGroup.findMany({
    where: groupsIn(range),
    select: { dateCreated: true },
  }),
  messagesSent: prisma.$queryRaw<DatedRow[]>`
    SELECT m.dateCreated AS dateCreated ${messageRowsIn(range)}
  `,
});

type CountRow = { count: bigint | number };

/**
 * How many rows each metric has in `range`, as one number each. Over the same
 * `where` and the same SQL as {@link seriesInstantQueries}, so a count and a
 * series cannot describe different populations.
 */
export const seriesCountQueries = (
  prisma: PrismaClient,
  range: SeriesRange,
) => ({
  signups: prisma.user.count({ where: signupsIn(range) }),
  profilesCreated: prisma.carpoolSearch.count({ where: profilesIn(range) }),
  requestsCreated: prisma.$queryRaw<CountRow[]>`
    SELECT CAST(COUNT(*) AS SIGNED) AS count ${requestRowsIn(range)}
  `,
  mixedRoleGroupsCreated: prisma.carpoolGroup.count({
    where: groupsIn(range),
  }),
  messagesSent: prisma.$queryRaw<CountRow[]>`
    SELECT CAST(COUNT(*) AS SIGNED) AS count ${messageRowsIn(range)}
  `,
});

/** The resolved {@link seriesCountQueries}, as plain numbers. */
export const countsFrom = (
  rows: Resolved<ReturnType<typeof seriesCountQueries>>,
): Record<SeriesMetric, number> => ({
  signups: rows.signups,
  profilesCreated: rows.profilesCreated,
  requestsCreated: Number(rows.requestsCreated[0]?.count ?? 0),
  mixedRoleGroupsCreated: rows.mixedRoleGroupsCreated,
  messagesSent: Number(rows.messagesSent[0]?.count ?? 0),
});

/** The resolved {@link seriesInstantQueries}, as instants per metric. */
export const instantsFrom = <K extends SeriesMetric>(
  rows: Pick<Resolved<ReturnType<typeof seriesInstantQueries>>, K>,
): Record<K, Date[]> =>
  Object.fromEntries(
    (Object.keys(rows) as K[]).map((metric) => [
      metric,
      // `$queryRaw` hands back a `Date` today; `new Date` keeps a string
      // from a different driver from silently bucketing nowhere.
      (rows[metric] as DatedRow[]).map((row) => new Date(row.dateCreated)),
    ]),
  ) as Record<K, Date[]>;

// ---------------------------------------------------------------------------
// Bucketing instants into Boston days and Monday weeks
// ---------------------------------------------------------------------------

/**
 * The bucket in `intervals` holding `instant`, or -1. `intervals` must be in
 * ascending order and not overlap, which every caller's are: consecutive
 * Boston days, or consecutive Monday weeks.
 *
 * A binary search over interval starts rather than a timezone conversion per
 * instant: a 366-day messages series can be tens of thousands of instants, and
 * the result is identical because each interval *is* a Boston midnight to the
 * next, resolved by `easternCalendar.ts`.
 */
const bucketIndex = (
  intervals: readonly EasternInterval[],
  instant: number,
): number => {
  let low = 0;
  let high = intervals.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (intervals[middle].start.getTime() <= instant) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found !== -1 && instant < intervals[found].end.getTime() ? found : -1;
};

/**
 * Buckets instants into the given Boston days and Monday weeks, one count per
 * metric per period. An instant outside every period is not counted.
 *
 * `dailyDates` must be ascending `YYYY-MM-DD`s and `weekStarts` ascending
 * Mondays; each point carries the metrics in the order `instants` names them.
 */
export const bucketSeries = <K extends string>(
  dailyDates: readonly string[],
  weekStarts: readonly string[],
  instants: Record<K, readonly Date[]>,
): {
  daily: ({ date: string } & Record<K, number>)[];
  weekly: ({ weekStart: string } & Record<K, number>)[];
} => {
  const metrics = Object.keys(instants) as K[];
  const zero = () =>
    Object.fromEntries(metrics.map((metric) => [metric, 0])) as Record<
      K,
      number
    >;

  const days = dailyDates.map(easternDay);
  const weeks = weekStarts.map(easternWeek);
  const byDay = dailyDates.map(zero);
  const byWeek = weekStarts.map(zero);

  for (const metric of metrics) {
    for (const instant of instants[metric]) {
      const time = instant.getTime();
      const day = bucketIndex(days, time);
      if (day !== -1) byDay[day][metric] += 1;
      const week = bucketIndex(weeks, time);
      if (week !== -1) byWeek[week][metric] += 1;
    }
  }

  return {
    daily: dailyDates.map((date, index) => ({ date, ...byDay[index] })),
    weekly: weekStarts.map((weekStart, index) => ({
      weekStart,
      ...byWeek[index],
    })),
  };
};

// ---------------------------------------------------------------------------
// Current state: what is true now, and cannot be read back later
// ---------------------------------------------------------------------------

export type RoleCounts = { DRIVER: number; RIDER: number; VIEWER: number };

export type LastSeenCounts = Record<LastSeenClass, number> & {
  noSession: number;
};

/** The baseline's `current` block, and the export's current-state snapshot. */
export type CurrentState = {
  countedUsers: number;
  onboardedUsers: number;
  searchOn: RoleCounts;
  liveSearch: RoleCounts;
  inCarpool: RoleCounts;
  conversations: { withMessages: number; twoWay: number };
  lastSeen: LastSeenCounts;
};

/**
 * Every current-state read, as of `now`. Lazy, like the series builders.
 *
 * The role counts return a role and a number; the session query groups by
 * user inside MySQL and returns only each user's newest expiry, never the
 * user it belongs to.
 */
export const currentStateQueries = (prisma: PrismaClient, now: Date) => ({
  countedUsers: prisma.user.count({ where: COUNTED_USER }),
  staffExcludedCount: prisma.user.count({ where: STAFF_USER }),
  onboardedUsers: prisma.user.count({ where: ONBOARDED_USER }),
  searchOnRows: prisma.carpoolSearch.groupBy({
    by: ["role"],
    where: SEARCH_ON,
    _count: { _all: true },
    orderBy: { role: "asc" },
  }),
  liveSearchRows: prisma.$queryRaw<{ role: Role; count: bigint }[]>`
    SELECT cs.role AS role, CAST(COUNT(*) AS SIGNED) AS count
    FROM carpool_search cs
    INNER JOIN user u ON u.id = cs.userId
    WHERE ${countedUserSql("u")} AND ${liveSearchSql("cs", now)}
    GROUP BY cs.role
  `,
  inCarpoolRows: prisma.carpoolSearch.groupBy({
    by: ["role"],
    where: IN_A_CARPOOL,
    _count: { _all: true },
    orderBy: { role: "asc" },
  }),
  // One row per counted conversation, reduced in MySQL to two numbers.
  // `COUNT(DISTINCT m.userId)` is the sender count; the ids never leave the
  // subquery. The population is exactly the messages the "messages sent"
  // series counts.
  conversationRows: prisma.$queryRaw<
    { withMessages: bigint; twoWay: bigint }[]
  >`
    SELECT
      CAST(COUNT(*) AS SIGNED) AS withMessages,
      CAST(COALESCE(SUM(senders >= ${TWO_WAY_MIN_DISTINCT_SENDERS}), 0) AS SIGNED) AS twoWay
    FROM (
      SELECT m.conversationId, COUNT(DISTINCT m.userId) AS senders
      ${COUNTED_MESSAGES_FROM_SQL}
      GROUP BY m.conversationId
    ) per_conversation
  `,
  // One row per counted user with a session: `MAX` is what makes a user with
  // two devices count once, by their newest. Grouped by the user column,
  // which is not selected.
  sessionRows: prisma.$queryRaw<{ newestExpires: Date }[]>`
    SELECT MAX(s.expires) AS newestExpires
    FROM session s
    INNER JOIN user u ON u.id = s.userId
    WHERE ${countedUserSql("u")}
    GROUP BY s.userId
  `,
});

const byRole = (
  rows: readonly { role: Role; count: number | bigint }[],
): RoleCounts => {
  const counts: RoleCounts = { DRIVER: 0, RIDER: 0, VIEWER: 0 };
  for (const row of rows) {
    counts[row.role] += Number(row.count);
  }
  return counts;
};

/** The resolved {@link currentStateQueries}, as the numbers they mean. */
export const assembleCurrentState = (
  rows: Resolved<ReturnType<typeof currentStateQueries>>,
  now: Date,
): CurrentState => {
  const lastSeen: LastSeenCounts = {
    under1Day: 0,
    days1To7: 0,
    days7To14: 0,
    days14To30: 0,
    lapsed: 0,
    beyondMaxAge: 0,
    noSession: rows.countedUsers - rows.sessionRows.length,
  };
  for (const row of rows.sessionRows) {
    lastSeen[lastSeenClass(new Date(row.newestExpires), now)] += 1;
  }

  const conversations = rows.conversationRows[0];

  return {
    countedUsers: rows.countedUsers,
    onboardedUsers: rows.onboardedUsers,
    searchOn: byRole(
      rows.searchOnRows.map((row) => ({
        role: row.role,
        count: row._count._all,
      })),
    ),
    liveSearch: byRole(rows.liveSearchRows),
    inCarpool: byRole(
      rows.inCarpoolRows.map((row) => ({
        role: row.role,
        count: row._count._all,
      })),
    ),
    conversations: {
      withMessages: Number(conversations?.withMessages ?? 0),
      twoWay: Number(conversations?.twoWay ?? 0),
    },
    lastSeen,
  };
};
