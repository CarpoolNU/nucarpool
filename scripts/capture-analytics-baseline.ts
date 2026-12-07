/**
 * Capture one day's analytics baseline as an aggregate-only JSON file
 * (SCRUM-824).
 *
 * A flyer campaign needs a "before" to compare against, and most of what it
 * would move exists only as "now": searches switched on, live searches,
 * users in a carpool, two-way conversations, how recently people were seen.
 * Those rows change or vanish, so a day nobody captured is lost for good.
 * This script records them, plus the daily and weekly series that can still
 * be read back, once per Boston calendar day.
 *
 * **Read-only. This script changes nothing in any database.** It issues
 * `count`, `findMany`, `groupBy` and parameterised `SELECT`s through
 * `$queryRaw`, and nothing else; a static test fails the suite if a write
 * method, a raw execute or a write statement appears in this file or in the
 * definitions it reads. The only thing it writes is one local file.
 *
 * **Aggregates only.** The output carries counts, Boston dates, version
 * numbers and fixed labels. No id, name, email or free text is selected into
 * an output field, and the file is validated before it is written: every
 * leaf must be a number or an allow-listed metadata string, so a stray id
 * fails the run instead of landing on disk.
 *
 * **Two tables are never read**, not even counted: the past-pairing record
 * and the message-contact record. SCRUM-636 limits admin reads of both to
 * where admins already read reports. `src/server/analytics/definitions.ts`
 * says more, and the static test enforces it by name.
 *
 * Every population, the staff exclusion and the bucket edges come from
 * `definitions.ts`; every day and week from `easternCalendar.ts`. Neither is
 * re-derived here, so this file and the dashboard cannot disagree about what
 * a carpool is, and this file and the report digest cannot disagree about
 * where a Monday begins.
 *
 * Usage:
 *   npx ts-node scripts/capture-analytics-baseline.ts --out-dir <dir> [--days N]
 *
 * `--out-dir` is required and must be **outside any git working tree**, so a
 * capture cannot be committed by accident. One file per Boston date,
 * `analytics-baseline-<YYYY-MM-DD>.json`, mode 0600 in a directory created
 * 0700. A second run on the same date changes nothing, queries nothing and
 * says "already captured". Exit 0 on a capture or an existing valid one, 1 on
 * anything else, including an existing file that is not a valid capture,
 * which is reported and never overwritten.
 */

import fs from "fs";
import path from "path";
import { randomBytes } from "crypto";
import { PrismaClient, Role } from "@prisma/client";
import {
  addCalendarDays,
  calendarDatesBetween,
  easternDateOf,
  easternWeekStartOf,
  isCalendarDate,
  zoneMidnight,
} from "../src/server/analytics/easternCalendar";
import {
  COUNTED_MIXED_ROLE_GROUP,
  COUNTED_USER,
  conversationHasRequestSql,
  countedRequestSql,
  countedUserSql,
  DEFINITIONS_VERSION,
  IN_A_CARPOOL,
  LAST_SEEN_BUCKETS,
  lastSeenClass,
  liveSearchSql,
  ONBOARDED_USER,
  SEARCH_ON,
  STAFF_USER,
  TWO_WAY_MIN_DISTINCT_SENDERS,
  type LastSeenClass,
} from "../src/server/analytics/definitions";
import { IMPORTED_SIGNUP_DATE_NOTE } from "../src/utils/adminDashboardLabels";
import { LOCAL_HOSTNAMES, normalizeHostname } from "../src/utils/seedGuard";
import { SCHEDULE_TIMEZONE } from "../src/utils/scheduleTime";

// ---------------------------------------------------------------------------
// Constants and arguments
// ---------------------------------------------------------------------------

/**
 * The version of the file's *shape*. Bumped when a field is added, removed or
 * renamed, so a reader can refuse a file it does not understand. Independent
 * of `DEFINITIONS_VERSION`, which tracks what the numbers mean.
 */
export const SCHEMA_VERSION = 1;

/** Four weeks: enough for a weekly series to show a trend, at a glance. */
export const DEFAULT_LOOKBACK_DAYS = 28;

/** A year and a day. The series is a lookback, not an export of history. */
export const MAX_LOOKBACK_DAYS = 366;

export const CAPTURE_FILE_PREFIX = "analytics-baseline-";

const CAPTURE_FILE_PATTERN = /^analytics-baseline-(\d{4}-\d{2}-\d{2})\.json$/;

/** The file a capture for `collectionDate` is written to. */
export const captureFileName = (collectionDate: string): string =>
  `${CAPTURE_FILE_PREFIX}${collectionDate}.json`;

/** The date the dashboard's import artifact sits on; see the note it cites. */
const IMPORTED_SIGNUP_DATE = "2024-10-21";

export type Options = { outDir: string; days: number };

/**
 * `--out-dir <dir>` (required) and `--days N` (optional). Anything else
 * throws, including `--apply`: there is nothing to apply, and accepting the
 * flag would suggest there were.
 */
export const parseArgs = (argv: readonly string[]): Options => {
  let outDir: string | undefined;
  let days = DEFAULT_LOOKBACK_DAYS;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out-dir") {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--") || value === "") {
        throw new Error("--out-dir expects a directory");
      }
      outDir = value;
    } else if (arg === "--days") {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 1 || value > MAX_LOOKBACK_DAYS) {
        throw new Error(
          `--days expects an integer from 1 to ${MAX_LOOKBACK_DAYS}, got ${argv[i]}`,
        );
      }
      days = value;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (outDir === undefined) {
    throw new Error(
      "--out-dir is required: a directory outside this repository",
    );
  }
  return { outDir, days };
};

export type TargetClass = "local" | "planetscale" | "other";

/**
 * Which kind of database `databaseUrl` names, and nothing more: the URL,
 * host, user and password never leave this function.
 *
 * "local" includes a `pscale connect` tunnel, which listens on 127.0.0.1 and
 * is indistinguishable from Docker by URL — the same limit
 * `provision-community-categories.ts` documents. "planetscale" cannot tell
 * staging from production either. It is a label for a reader of the file,
 * not a guard: this script writes nothing, so it runs against any target.
 */
export const classifyTarget = (
  databaseUrl: string | undefined,
): TargetClass => {
  if (!databaseUrl) {
    return "other";
  }
  let hostname: string;
  try {
    hostname = normalizeHostname(new URL(databaseUrl).hostname);
  } catch {
    return "other";
  }
  if (LOCAL_HOSTNAMES.has(hostname)) {
    return "local";
  }
  if (hostname.endsWith(".psdb.cloud")) {
    return "planetscale";
  }
  return "other";
};

// ---------------------------------------------------------------------------
// The output shape
// ---------------------------------------------------------------------------

type RoleCounts = { DRIVER: number; RIDER: number; VIEWER: number };

type SeriesCounts = {
  signups: number;
  requestsCreated: number;
  mixedRoleGroupsCreated: number;
};

export type DailyPoint = { date: string } & SeriesCounts;
export type WeeklyPoint = { weekStart: string } & SeriesCounts;

export type LastSeenCounts = Record<LastSeenClass, number> & {
  noSession: number;
};

export type Baseline = {
  metadata: {
    schemaVersion: number;
    definitionsVersion: number;
    capturedAt: string;
    collectionDate: string;
    timezone: string;
    weekStartsOn: string;
    lookbackDays: number;
    target: TargetClass;
    staffExcludedCount: number;
    missingCollectionDates: string[];
  };
  series: { daily: DailyPoint[]; weekly: WeeklyPoint[] };
  current: {
    countedUsers: number;
    onboardedUsers: number;
    searchOn: RoleCounts;
    liveSearch: RoleCounts;
    inCarpool: RoleCounts;
    conversations: { withMessages: number; twoWay: number };
    lastSeen: LastSeenCounts;
  };
  notes: Partial<Record<NoteKey, string>>;
};

/**
 * The fixed sentences a capture may carry, and the only free-standing
 * strings it may carry. The validator compares each note against this table
 * exactly, so a note cannot become a channel for data.
 */
export const NOTES = {
  population:
    "Counts are over users with an email and permission USER; ADMIN and MANAGER " +
    "accounts are excluded everywhere, and staffExcludedCount says how many.",
  series:
    "Daily points are complete America/New_York days before collectionDate. " +
    "Weekly points are complete Monday-start America/New_York weeks before the " +
    "week containing collectionDate.",
  requestsCreated:
    "Lower bound: surviving requests only. A declined or withdrawn request is " +
    "deleted, so a past day can read lower in a later capture.",
  mixedRoleGroupsCreated:
    "Lower bound: surviving mixed-role groups only. A dissolved group is deleted, " +
    "and one that lost its last driver or rider stops counting.",
  lastSeen:
    "Approximate: last seen is the newest session expiry minus the 30-day session " +
    "lifetime, accurate to about a day. lapsed means at least 30 days.",
  importedSignups: IMPORTED_SIGNUP_DATE_NOTE,
} as const;

export type NoteKey = keyof typeof NOTES;

// ---------------------------------------------------------------------------
// The aggregate-only validator
// ---------------------------------------------------------------------------

const TARGET_CLASSES: ReadonlySet<string> = new Set([
  "local",
  "planetscale",
  "other",
]);

const isIsoUtcInstant = (value: string): boolean =>
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
  new Date(value).toISOString() === value;

/**
 * Every place a string may appear, by path with array indices written `[]`,
 * and what it must be there. A string anywhere else is a finding.
 */
const STRING_LEAF_RULES: Readonly<Record<string, (value: string) => boolean>> =
  {
    "metadata.capturedAt": isIsoUtcInstant,
    "metadata.collectionDate": isCalendarDate,
    "metadata.timezone": (value) => value === SCHEDULE_TIMEZONE,
    "metadata.weekStartsOn": (value) => value === "monday",
    "metadata.target": (value) => TARGET_CLASSES.has(value),
    "metadata.missingCollectionDates[]": isCalendarDate,
    "series.daily[].date": isCalendarDate,
    "series.weekly[].weekStart": isCalendarDate,
    ...Object.fromEntries(
      Object.entries(NOTES).map(([key, text]) => [
        `notes.${key}`,
        (value: string) => value === text,
      ]),
    ),
  };

/**
 * Every object key a capture may use. Keys are checked as well as values,
 * because a map keyed by something stored — a city, a user id — would carry
 * data in its keys while every value was a harmless number.
 */
const KNOWN_KEYS: ReadonlySet<string> = new Set([
  "metadata",
  "schemaVersion",
  "definitionsVersion",
  "capturedAt",
  "collectionDate",
  "timezone",
  "weekStartsOn",
  "lookbackDays",
  "target",
  "staffExcludedCount",
  "missingCollectionDates",
  "series",
  "daily",
  "weekly",
  "date",
  "weekStart",
  "signups",
  "requestsCreated",
  "mixedRoleGroupsCreated",
  "current",
  "countedUsers",
  "onboardedUsers",
  "searchOn",
  "liveSearch",
  "inCarpool",
  ...Object.values(Role),
  "conversations",
  "withMessages",
  "twoWay",
  "lastSeen",
  ...LAST_SEEN_BUCKETS.map((bucket) => bucket.key),
  "lapsed",
  "beyondMaxAge",
  "noSession",
  "notes",
  ...Object.keys(NOTES),
]);

/**
 * Walks `value` and returns every leaf that is not aggregate-safe, as
 * `path: reason`. Empty means clean.
 *
 * A number must be finite and non-negative: everything here is a count or a
 * version. A string must match its path's rule in `STRING_LEAF_RULES`.
 * Anything else — a boolean, a `null`, a string in an unexpected place, an
 * unknown key — is a finding. Fails closed: a new field has to be added to
 * the allow-lists before it can be written.
 */
export const findNonAggregateLeaves = (value: unknown): string[] => {
  const findings: string[] = [];

  const walk = (node: unknown, pattern: string, where: string) => {
    if (typeof node === "number") {
      if (!Number.isFinite(node) || node < 0) {
        findings.push(`${where}: not a finite non-negative number`);
      }
      return;
    }
    if (typeof node === "string") {
      const rule = STRING_LEAF_RULES[pattern];
      if (!rule || !rule(node)) {
        findings.push(`${where}: string not allowed here`);
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) =>
        walk(item, `${pattern}[]`, `${where}[${index}]`),
      );
      return;
    }
    if (node !== null && typeof node === "object") {
      for (const [key, child] of Object.entries(node)) {
        // The key itself is deliberately not echoed: an unknown key is
        // exactly the case where it might be a stored value.
        if (!KNOWN_KEYS.has(key)) {
          findings.push(`${where || "(root)"}: unknown key`);
          continue;
        }
        walk(
          child,
          pattern ? `${pattern}.${key}` : key,
          where ? `${where}.${key}` : key,
        );
      }
      return;
    }
    findings.push(
      `${where || "(root)"}: ${node === null ? "null" : typeof node}`,
    );
  };

  walk(value, "", "");
  return findings;
};

/**
 * Whether `value` is a capture this version of the script wrote: aggregate
 * only, the right schema version, and its required fields present. Returns
 * the problems found, empty when valid.
 */
export const validateBaseline = (value: unknown): string[] => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return ["not a JSON object"];
  }
  const problems = findNonAggregateLeaves(value);
  const candidate = value as Partial<Baseline>;
  const metadata = candidate.metadata;

  if (!metadata || typeof metadata !== "object") {
    return [...problems, "metadata is missing"];
  }
  if (metadata.schemaVersion !== SCHEMA_VERSION) {
    problems.push(`schemaVersion is not ${SCHEMA_VERSION}`);
  }
  const required: (keyof Baseline["metadata"])[] = [
    "definitionsVersion",
    "capturedAt",
    "collectionDate",
    "timezone",
    "weekStartsOn",
    "lookbackDays",
    "target",
    "staffExcludedCount",
    "missingCollectionDates",
  ];
  for (const field of required) {
    if (metadata[field] === undefined) {
      problems.push(`metadata.${field} is missing`);
    }
  }
  if (
    !candidate.series ||
    !Array.isArray(candidate.series.daily) ||
    !Array.isArray(candidate.series.weekly)
  ) {
    problems.push("series is missing");
  }
  if (!candidate.current || typeof candidate.current !== "object") {
    problems.push("current is missing");
  }
  return problems;
};

// ---------------------------------------------------------------------------
// Collecting the numbers
// ---------------------------------------------------------------------------

/**
 * The days and weeks a capture on `collectionDate` covers.
 *
 * Only complete periods. A capture runs at some hour of its own day, so
 * "today" is partial and would read low in every file; the daily series ends
 * yesterday and the weekly series ends with the week before this one. Each
 * capture re-reads the whole lookback, which is the point for the two
 * lower-bound series: a later file shows how far a past day has fallen.
 */
export const lookbackPeriods = (collectionDate: string, days: number) => {
  const dailyDates = calendarDatesBetween(
    addCalendarDays(collectionDate, -days),
    addCalendarDays(collectionDate, -1),
  );
  const currentWeekStart = easternWeekStartOf(zoneMidnight(collectionDate));
  const weekCount = Math.ceil(days / 7);
  const weekStarts = Array.from({ length: weekCount }, (_, index) =>
    addCalendarDays(currentWeekStart, -7 * (weekCount - index)),
  );

  const earliest =
    weekStarts[0] < dailyDates[0] ? weekStarts[0] : dailyDates[0];
  return {
    dailyDates,
    weekStarts,
    /** Every instant either series reads, as one half-open range. */
    range: { gte: zoneMidnight(earliest), lt: zoneMidnight(collectionDate) },
    /** The first date either series covers, for the import note. */
    earliest,
  };
};

/** Buckets instants into the given Boston days and Monday weeks. */
export const bucketSeries = (
  dailyDates: readonly string[],
  weekStarts: readonly string[],
  instants: Record<keyof SeriesCounts, readonly Date[]>,
): { daily: DailyPoint[]; weekly: WeeklyPoint[] } => {
  const zero = (): SeriesCounts => ({
    signups: 0,
    requestsCreated: 0,
    mixedRoleGroupsCreated: 0,
  });
  const byDay = new Map(dailyDates.map((date) => [date, zero()]));
  const byWeek = new Map(weekStarts.map((date) => [date, zero()]));

  for (const metric of Object.keys(instants) as (keyof SeriesCounts)[]) {
    for (const instant of instants[metric]) {
      const day = byDay.get(easternDateOf(instant));
      if (day) day[metric] += 1;
      const week = byWeek.get(easternWeekStartOf(instant));
      if (week) week[metric] += 1;
    }
  }

  return {
    daily: dailyDates.map((date) => ({ date, ...byDay.get(date)! })),
    weekly: weekStarts.map((weekStart) => ({
      weekStart,
      ...byWeek.get(weekStart)!,
    })),
  };
};

const byRole = (
  rows: readonly { role: Role; count: number | bigint }[],
): RoleCounts => {
  const counts: RoleCounts = { DRIVER: 0, RIDER: 0, VIEWER: 0 };
  for (const row of rows) {
    counts[row.role] += Number(row.count);
  }
  return counts;
};

export type CollectOptions = {
  lookbackDays: number;
  target: TargetClass;
  missingCollectionDates: readonly string[];
};

/**
 * Reads every number a capture holds, as of `now`, and assembles it.
 *
 * One batched `$transaction`, so under MySQL's default REPEATABLE READ every
 * query reads the same snapshot and the counts in one file agree with each
 * other — a request accepted mid-run cannot appear in one total and not in
 * another. A batch of reads is still only reads.
 *
 * No query selects an id, an email or any text column into its result. The
 * series queries return one timestamp per row; the role counts return a role
 * and a number; the session query groups by user inside MySQL and returns
 * only each user's newest expiry.
 */
export const collectBaseline = async (
  prisma: PrismaClient,
  now: Date,
  options: CollectOptions,
): Promise<Baseline> => {
  const collectionDate = easternDateOf(now);
  const { dailyDates, weekStarts, range, earliest } = lookbackPeriods(
    collectionDate,
    options.lookbackDays,
  );

  const [
    countedUsers,
    staffExcludedCount,
    onboardedUsers,
    signupRows,
    groupRows,
    requestRows,
    searchOnRows,
    liveSearchRows,
    inCarpoolRows,
    conversationRows,
    sessionRows,
  ] = await prisma.$transaction([
    prisma.user.count({ where: COUNTED_USER }),
    prisma.user.count({ where: STAFF_USER }),
    prisma.user.count({ where: ONBOARDED_USER }),
    prisma.user.findMany({
      where: { AND: [COUNTED_USER, { dateCreated: range }] },
      select: { dateCreated: true },
    }),
    prisma.carpoolGroup.findMany({
      where: { AND: [COUNTED_MIXED_ROLE_GROUP, { dateCreated: range }] },
      select: { dateCreated: true },
    }),
    prisma.$queryRaw<{ dateCreated: Date }[]>`
      SELECT r.dateCreated AS dateCreated
      FROM request r
      INNER JOIN user f ON f.id = r.fromUserId
      INNER JOIN user t ON t.id = r.toUserId
      WHERE ${countedRequestSql("r", "f", "t")}
        AND r.dateCreated >= ${range.gte}
        AND r.dateCreated < ${range.lt}
    `,
    prisma.carpoolSearch.groupBy({
      by: ["role"],
      where: SEARCH_ON,
      _count: { _all: true },
      orderBy: { role: "asc" },
    }),
    prisma.$queryRaw<{ role: Role; count: bigint }[]>`
      SELECT cs.role AS role, CAST(COUNT(*) AS SIGNED) AS count
      FROM carpool_search cs
      INNER JOIN user u ON u.id = cs.userId
      WHERE ${countedUserSql("u")} AND ${liveSearchSql("cs", now)}
      GROUP BY cs.role
    `,
    prisma.carpoolSearch.groupBy({
      by: ["role"],
      where: IN_A_CARPOOL,
      _count: { _all: true },
      orderBy: { role: "asc" },
    }),
    // One row per conversation of a counted request with a message from a
    // counted user, reduced in MySQL to two numbers. The request filter keeps
    // a self-request's or a staff test request's thread out, the same
    // population the request series counts. `COUNT(DISTINCT m.userId)` is the
    // sender count; the ids never leave the subquery.
    prisma.$queryRaw<{ withMessages: bigint; twoWay: bigint }[]>`
      SELECT
        CAST(COUNT(*) AS SIGNED) AS withMessages,
        CAST(COALESCE(SUM(senders >= ${TWO_WAY_MIN_DISTINCT_SENDERS}), 0) AS SIGNED) AS twoWay
      FROM (
        SELECT m.conversationId, COUNT(DISTINCT m.userId) AS senders
        FROM message m
        INNER JOIN user u ON u.id = m.userId
        INNER JOIN conversation c ON c.id = m.conversationId
        INNER JOIN request r ON ${conversationHasRequestSql("c", "r")}
        INNER JOIN user rf ON rf.id = r.fromUserId
        INNER JOIN user rt ON rt.id = r.toUserId
        WHERE ${countedUserSql("u")}
          AND ${countedRequestSql("r", "rf", "rt")}
        GROUP BY m.conversationId
      ) per_conversation
    `,
    // One row per counted user with a session: `MAX` is what makes a user
    // with two devices count once, by their newest. Grouped by the user
    // column, which is not selected.
    prisma.$queryRaw<{ newestExpires: Date }[]>`
      SELECT MAX(s.expires) AS newestExpires
      FROM session s
      INNER JOIN user u ON u.id = s.userId
      WHERE ${countedUserSql("u")}
      GROUP BY s.userId
    `,
  ]);

  const lastSeen: LastSeenCounts = {
    under1Day: 0,
    days1To7: 0,
    days7To14: 0,
    days14To30: 0,
    lapsed: 0,
    beyondMaxAge: 0,
    noSession: countedUsers - sessionRows.length,
  };
  for (const row of sessionRows) {
    lastSeen[lastSeenClass(new Date(row.newestExpires), now)] += 1;
  }

  const notes: Baseline["notes"] = {
    population: NOTES.population,
    series: NOTES.series,
    requestsCreated: NOTES.requestsCreated,
    mixedRoleGroupsCreated: NOTES.mixedRoleGroupsCreated,
    lastSeen: NOTES.lastSeen,
  };
  // Only when the lookback reaches the date the dashboard warns about, so
  // the note means "this series contains the artifact" rather than nothing.
  if (earliest <= IMPORTED_SIGNUP_DATE) {
    notes.importedSignups = NOTES.importedSignups;
  }

  const conversations = conversationRows[0];

  return {
    metadata: {
      schemaVersion: SCHEMA_VERSION,
      definitionsVersion: DEFINITIONS_VERSION,
      capturedAt: now.toISOString(),
      collectionDate,
      timezone: SCHEDULE_TIMEZONE,
      weekStartsOn: "monday",
      lookbackDays: options.lookbackDays,
      target: options.target,
      staffExcludedCount,
      missingCollectionDates: [...options.missingCollectionDates],
    },
    series: bucketSeries(dailyDates, weekStarts, {
      signups: signupRows.map((row) => row.dateCreated),
      requestsCreated: requestRows.map((row) => new Date(row.dateCreated)),
      mixedRoleGroupsCreated: groupRows.map((row) => row.dateCreated),
    }),
    current: {
      countedUsers,
      onboardedUsers,
      searchOn: byRole(
        searchOnRows.map((row) => ({ role: row.role, count: row._count._all })),
      ),
      liveSearch: byRole(liveSearchRows),
      inCarpool: byRole(
        inCarpoolRows.map((row) => ({
          role: row.role,
          count: row._count._all,
        })),
      ),
      conversations: {
        withMessages: Number(conversations?.withMessages ?? 0),
        twoWay: Number(conversations?.twoWay ?? 0),
      },
      lastSeen,
    },
    notes,
  };
};

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/**
 * The git working tree `dir` is inside, or null.
 *
 * Walks up from `dir` looking for a `.git` entry, file or directory — a
 * worktree has a `.git` file — so any repository counts, not only this one: a
 * capture written into another checkout can be committed from there just as
 * easily. `dir` should already be a real path, so a symlink cannot hide a
 * repository behind it.
 */
export const findEnclosingGitWorkTree = (dir: string): string | null => {
  let current = dir;
  for (;;) {
    if (fs.existsSync(path.join(current, ".git"))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
};

/**
 * `outDir` as an absolute real path, resolving symlinks in whatever part of
 * it already exists. The rest is appended as written, since a directory that
 * does not exist yet cannot be a symlink.
 */
export const resolveRealPath = (outDir: string, cwd: string): string => {
  const absolute = path.resolve(cwd, outDir);
  const pending: string[] = [];
  let existing = absolute;
  while (!fs.existsSync(existing)) {
    pending.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  return path.join(fs.realpathSync(existing), ...pending);
};

export type ExistingCapture =
  | { status: "valid"; capturedAt: string }
  | { status: "invalid"; reason: string };

/** Reads and validates a capture file that is known to exist. */
export const readCapture = (
  file: string,
  collectionDate: string,
): ExistingCapture => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { status: "invalid", reason: "it is not valid JSON" };
  }
  const problems = validateBaseline(parsed);
  if (problems.length > 0) {
    return {
      status: "invalid",
      reason: `it does not validate (${problems.slice(0, 3).join("; ")})`,
    };
  }
  const metadata = (parsed as Baseline).metadata;
  if (metadata.collectionDate !== collectionDate) {
    return {
      status: "invalid",
      reason: `its collectionDate is ${metadata.collectionDate}, not ${collectionDate}`,
    };
  }
  return { status: "valid", capturedAt: metadata.capturedAt };
};

/**
 * The capture dates already in `dir`, split into those whose file validates
 * and those whose file does not.
 */
export const scanCaptures = (
  dir: string,
): { valid: string[]; invalid: string[] } => {
  const valid: string[] = [];
  const invalid: string[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const match = CAPTURE_FILE_PATTERN.exec(name);
    if (!match || !isCalendarDate(match[1])) continue;
    const date = match[1];
    const result = readCapture(path.join(dir, name), date);
    (result.status === "valid" ? valid : invalid).push(date);
  }
  return { valid, invalid };
};

/**
 * Boston dates from the earliest valid capture up to the day before
 * `collectionDate` that have no valid capture. A date whose file exists but
 * does not validate is missing too: the data for it was not recorded.
 *
 * Today is never a gap: it is the date being captured now.
 */
export const findMissingDates = (
  validDates: readonly string[],
  collectionDate: string,
): string[] => {
  const before = validDates.filter((date) => date < collectionDate).sort();
  if (before.length === 0) return [];
  const present = new Set(before);
  return calendarDatesBetween(
    before[0],
    addCalendarDays(collectionDate, -1),
  ).filter((date) => !present.has(date));
};

/**
 * Writes `contents` to `finalPath` only if nothing is there, atomically.
 *
 * A temp sibling is written with mode 0600 and fsynced, then hard-linked to
 * the final name. `link` fails with EEXIST rather than replacing a file, so
 * two runs racing for the same date cannot overwrite each other, and a crash
 * leaves either a complete file or none — never a partial one under the
 * final name. Returns "exists" when the link lost that race.
 */
export const writeNoClobber = (
  finalPath: string,
  contents: string,
): "written" | "exists" => {
  const tempPath = path.join(
    path.dirname(finalPath),
    `.${path.basename(finalPath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );

  const fd = fs.openSync(tempPath, "wx", 0o600);
  try {
    // The open mode is filtered through the umask; this is not.
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, contents);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  try {
    fs.linkSync(tempPath, finalPath);
    return "written";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return "exists";
    }
    throw error;
  } finally {
    fs.unlinkSync(tempPath);
  }
};

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

export type RunParams = {
  outDir: string;
  days: number;
  now: Date;
  cwd: string;
  /**
   * Only called when there is no capture for today yet, and given the same
   * `now`, so the file's collection date and its numbers cannot straddle a
   * midnight.
   */
  collect: (
    now: Date,
    missingCollectionDates: readonly string[],
  ) => Promise<Baseline>;
  log: (line: string) => void;
};

export type RunResult = {
  exitCode: 0 | 1;
  outcome: "captured" | "already-captured" | "refused" | "invalid-existing";
  file?: string;
};

const summarise = (baseline: Baseline, log: (line: string) => void) => {
  const { metadata, current, series } = baseline;
  const roles = (counts: RoleCounts) =>
    `driver ${counts.DRIVER}, rider ${counts.RIDER}, viewer ${counts.VIEWER}`;
  const total = (metric: keyof SeriesCounts) =>
    series.daily.reduce((sum, point) => sum + point[metric], 0);

  log(
    `collection date ${metadata.collectionDate} (${metadata.timezone}), target ${metadata.target}`,
  );
  log(
    `users ${current.countedUsers} (staff excluded: ${metadata.staffExcludedCount}), onboarded ${current.onboardedUsers}`,
  );
  log(`search on: ${roles(current.searchOn)}`);
  log(`live search: ${roles(current.liveSearch)}`);
  log(`in a carpool: ${roles(current.inCarpool)}`);
  log(
    `conversations with messages ${current.conversations.withMessages}, two-way ${current.conversations.twoWay}`,
  );
  const seen = current.lastSeen;
  log(
    `last seen: <1d ${seen.under1Day}, 1-7d ${seen.days1To7}, 7-14d ${seen.days7To14}, ` +
      `14-30d ${seen.days14To30}, lapsed ${seen.lapsed}, no session ${seen.noSession}` +
      (seen.beyondMaxAge ? `, beyond maxAge ${seen.beyondMaxAge}` : ""),
  );
  log(
    `last ${metadata.lookbackDays} days: signups ${total("signups")}, ` +
      `requests ${total("requestsCreated")} (lower bound), ` +
      `groups ${total("mixedRoleGroupsCreated")} (lower bound)`,
  );
};

/**
 * One capture, end to end. Everything that touches the clock, the database
 * or the console is a parameter, so the tests drive it against a temp
 * directory with a pinned `now` and a fake `collect`.
 *
 * The order is what makes a repeat run free: the existing file is checked
 * before `collect` is called, so a day already captured costs no query.
 */
export const runCapture = async (params: RunParams): Promise<RunResult> => {
  const { log } = params;
  const collectionDate = easternDateOf(params.now);
  const outDir = resolveRealPath(params.outDir, params.cwd);

  const repository = findEnclosingGitWorkTree(outDir);
  if (repository !== null) {
    log(
      `Refusing to write: ${outDir} is inside a git working tree (${repository}). ` +
        `Captures hold production aggregates and must stay out of every repository.`,
    );
    return { exitCode: 1, outcome: "refused" };
  }

  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });

  const { valid, invalid } = scanCaptures(outDir);
  const missing = findMissingDates(valid, collectionDate);
  log(
    missing.length === 0
      ? "no missing collection dates"
      : `missing collection dates (${missing.length}): ${missing.join(", ")}`,
  );
  for (const date of invalid) {
    log(`warning: ${captureFileName(date)} exists but is not a valid capture`);
  }

  const finalPath = path.join(outDir, captureFileName(collectionDate));

  const reportExisting = (): RunResult => {
    const existing = readCapture(finalPath, collectionDate);
    if (existing.status === "valid") {
      log(`already captured at ${existing.capturedAt}`);
      log(finalPath);
      return { exitCode: 0, outcome: "already-captured", file: finalPath };
    }
    log(
      `${finalPath} already exists but ${existing.reason}. ` +
        `It has not been overwritten; move it aside after checking it.`,
    );
    return { exitCode: 1, outcome: "invalid-existing", file: finalPath };
  };

  if (fs.existsSync(finalPath)) {
    return reportExisting();
  }

  const baseline = await params.collect(params.now, missing);
  const problems = validateBaseline(baseline);
  if (problems.length > 0) {
    // A bug, not a data condition: refuse rather than write a file that
    // might carry something other than aggregates.
    throw new Error(
      `the capture failed its own validation: ${problems.join("; ")}`,
    );
  }

  const written = writeNoClobber(
    finalPath,
    `${JSON.stringify(baseline, null, 2)}\n`,
  );
  if (written === "exists") {
    // Another run won the race between the check above and the link.
    return reportExisting();
  }

  summarise(baseline, log);
  log(finalPath);
  return { exitCode: 0, outcome: "captured", file: finalPath };
};

const main = async () => {
  const options = parseArgs(process.argv.slice(2));
  let prisma: PrismaClient | undefined;

  try {
    const result = await runCapture({
      outDir: options.outDir,
      days: options.days,
      now: new Date(),
      cwd: process.cwd(),
      log: (line) => console.log(line),
      collect: (now, missingCollectionDates) => {
        // Constructed only once a capture is actually needed. The client
        // loads `.env` itself, so the target is classified after it exists;
        // only the class is kept, never the URL.
        prisma = new PrismaClient();
        return collectBaseline(prisma, now, {
          lookbackDays: options.days,
          target: classifyTarget(process.env.DATABASE_URL),
          missingCollectionDates,
        });
      },
    });
    process.exitCode = result.exitCode;
  } finally {
    await prisma?.$disconnect();
  }
};

// Guarded so the tests can import the pieces without opening a connection.
if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
