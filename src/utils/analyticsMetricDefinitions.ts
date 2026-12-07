import type { SeriesMetric } from "../server/analytics/aggregates";

/**
 * What every column in the admin dashboard's export means (SCRUM-829). This
 * is the source of `metric_definitions.csv`.
 *
 * A spreadsheet carries no caption, so a number read out of one export and
 * set beside another has to say what it counts, which population, from which
 * table, and how it can mislead. Every column of every data file in the zip
 * has a row here; `campaignExportCsv.test.ts` fails if a builder writes a
 * column this table does not describe.
 *
 * Each row carries one {@link MetricKind}. Those four kinds are the
 * distinction the export exists to make: a **historical series** can be read
 * back later, a **surviving-record count** can shrink after the fact, a
 * **current-state snapshot** is true only when it was taken, and an
 * **estimated** figure is inferred. `label` and `metadata` columns are not
 * measurements.
 *
 * Wording rules, because each string is also a CSV cell and a sentence an
 * analyst will quote: plain prose, no leading `=`, `+`, `-` or `@`, and no
 * claim the code does not make. Change a definition here in the same change
 * that changes the query it describes.
 *
 * Imports only a *type* from the server, so nothing from Prisma reaches the
 * browser bundle.
 */

export const METRIC_KINDS = {
  historical_series:
    "Historical series: counts rows by creation date, from a table no code path removes rows from, so a past period reads the same in every export.",
  surviving_record_count:
    "Surviving-record count: counts only rows that still exist. Rows are removed on decline, withdrawal or dissolution, so a past period can read lower in a later export. A lower bound on what happened.",
  current_state_snapshot:
    "Current-state snapshot: true at the collection time only and not affected by the selected date range. It cannot be reconstructed for a past date.",
  estimated:
    "Estimated: inferred from another value rather than recorded, accurate only within the stated tolerance.",
  label: "Label: names the row (a date, a role, a stage). Not a measurement.",
  metadata: "Metadata: describes the export itself. Not a measurement.",
} as const;

export type MetricKind = keyof typeof METRIC_KINDS;

/** Which set of definitions a column follows. */
export type DefinitionSet = "legacy" | "shared";

export type MetricDefinition = {
  /** The file stem: the name in the zip without any date suffix or `.csv`. */
  file: string;
  /** The column header, exactly as the file writes it. */
  column: string;
  kind: MetricKind;
  definitions: DefinitionSet;
  /** Whether the dashboard's date range changes this column. */
  affectedByDateRange: boolean;
  definition: string;
  source: string;
  population: string;
  limitations: string;
};

// ---------------------------------------------------------------------------
// Shared phrasing
// ---------------------------------------------------------------------------

const NONE = "None.";
const NOT_APPLICABLE = "Not applicable.";

const COUNTED_USERS =
  "Users with an email and permission USER. ADMIN and MANAGER accounts are excluded at the query and counted in staff_excluded.";

const LEGACY_USERS =
  "Every user with an email, staff (ADMIN and MANAGER) included. A user with no carpool profile counts as a VIEWER with status INACTIVE.";

const LEGACY_ACTIVE_SEARCHES =
  "Users with an email (staff included) whose carpool profile has status ACTIVE.";

const STATUS_IS_A_SWITCH =
  "Status is the user's own on/off switch, not whether their co-op is running, so an ended co-op left switched on still counts as active.";

const CUMULATIVE =
  "Since the beginning of the data, up to the end of this period. It is the same for a given period whichever date range is selected.";

const BOSTON_DAY = "an America/New_York calendar day";
const BOSTON_WEEK =
  "a Monday-start America/New_York week (Monday 00:00 to the next Monday 00:00)";

// ---------------------------------------------------------------------------
// The campaign series
// ---------------------------------------------------------------------------

type SeriesMeaning = {
  column: string;
  /** The growth chart's legend label for this metric's cumulative line. */
  chartLabel: string;
  kind: MetricKind;
  noun: string;
  source: string;
  population: string;
  limitations: string;
};

/** The five creation-dated metrics, in the order the files write them. */
export const SERIES_COLUMNS = {
  signups: {
    column: "signups",
    chartLabel: "Users signed up",
    kind: "historical_series",
    noun: "user accounts created",
    source: "user.dateCreated",
    population: COUNTED_USERS,
    limitations:
      "Signup dates on or before 2024-10-21 were overwritten when the data was imported, so the jump that week is an artifact, not real growth. An account is not a completed profile.",
  },
  profilesCreated: {
    column: "profiles_created",
    chartLabel: "Profiles created",
    kind: "historical_series",
    noun: "carpool profiles first saved",
    source: "carpool_search.date_created",
    population: `One profile per user. ${COUNTED_USERS}`,
    limitations:
      "Profiles that existed before the carpool_search table was introduced in November 2025 carry the date they were copied into it, not the date they were first saved, so do not read growth from periods before then. No code path removes a profile today; one would go only with its user. Editing a profile does not move the date.",
  },
  requestsCreated: {
    column: "requests_created",
    chartLabel: "Requests sent",
    kind: "surviving_record_count",
    noun: "carpool requests sent",
    source: "request.dateCreated",
    population:
      "Requests between two different counted users. Self-requests and requests to or from ADMIN and MANAGER accounts are excluded.",
    limitations:
      "Surviving rows only: a declined or withdrawn request is deleted, and so is one whose carpool parts. A past period can read lower in a later export.",
  },
  mixedRoleGroupsCreated: {
    column: "carpools_formed",
    chartLabel: "Carpools formed",
    kind: "surviving_record_count",
    noun: "carpool groups created",
    source:
      "group.dateCreated, with carpool_search.role and carpool_search.carpoolId",
    population:
      "Groups that now have at least one DRIVER and at least one RIDER who are counted users.",
    limitations:
      "Surviving groups only: a dissolved group is deleted, and a group that has lost its last counted driver or rider stops counting, so a past period can read lower in a later export. Membership is judged now, not when the group was created.",
  },
  messagesSent: {
    column: "messages_sent",
    chartLabel: "Messages sent",
    kind: "surviving_record_count",
    noun: "messages sent, including the opening message of each request",
    source: "message.dateCreated",
    population:
      "Messages from counted users in conversations of surviving counted requests. Orphan conversations with no request are excluded.",
    limitations:
      "Surviving rows only: deleting a request deletes its conversation and every message in it. A past period can read lower in a later export.",
  },
} as const satisfies Record<SeriesMetric, SeriesMeaning>;

/** The five metrics in file order, typed. */
export const SERIES_METRIC_ORDER = Object.keys(
  SERIES_COLUMNS,
) as SeriesMetric[];

const seriesRows = (
  file: string,
  period: "day" | "week",
): MetricDefinition[] => {
  const unit = period === "day" ? BOSTON_DAY : BOSTON_WEEK;
  const suffix = period === "day" ? "on_day" : "in_week";
  return SERIES_METRIC_ORDER.flatMap((metric) => {
    const meaning: SeriesMeaning = SERIES_COLUMNS[metric];
    const shared = {
      file,
      kind: meaning.kind,
      definitions: "shared" as const,
      source: meaning.source,
      population: meaning.population,
    };
    return [
      {
        ...shared,
        column: `${meaning.column}_${suffix}`,
        affectedByDateRange: true,
        definition: `Number of ${meaning.noun} during ${unit}${
          period === "week"
            ? ", counting only the week's days inside the date range"
            : ""
        }.`,
        limitations: meaning.limitations,
      },
      {
        ...shared,
        column: `${meaning.column}_cumulative`,
        affectedByDateRange: false,
        definition: `Total ${meaning.noun}. ${CUMULATIVE}`,
        limitations: meaning.limitations,
      },
    ];
  });
};

const CAMPAIGN_DAILY: MetricDefinition[] = [
  {
    file: "campaign_daily_series",
    column: "date",
    kind: "label",
    definitions: "shared",
    affectedByDateRange: true,
    definition: `The day, as ${BOSTON_DAY}, written YYYY-MM-DD. One row per day of the selected range.`,
    source: NOT_APPLICABLE,
    population: NOT_APPLICABLE,
    limitations:
      "Days are 23 or 25 hours long on the two DST transition dates.",
  },
  {
    file: "campaign_daily_series",
    column: "complete",
    kind: "metadata",
    definitions: "shared",
    affectedByDateRange: false,
    definition:
      "yes once the day has ended at collection time; no for today, whose counts are still growing.",
    source: NOT_APPLICABLE,
    population: NOT_APPLICABLE,
    limitations: NONE,
  },
  ...seriesRows("campaign_daily_series", "day"),
];

const CAMPAIGN_WEEKLY: MetricDefinition[] = [
  {
    file: "campaign_weekly_series",
    column: "week_start",
    kind: "label",
    definitions: "shared",
    affectedByDateRange: true,
    definition: `The Monday that opens ${BOSTON_WEEK}, written YYYY-MM-DD.`,
    source: NOT_APPLICABLE,
    population: NOT_APPLICABLE,
    limitations:
      "A week is 167 or 169 hours long across a DST transition; it always runs Monday midnight to Monday midnight local time.",
  },
  {
    file: "campaign_weekly_series",
    column: "week_end",
    kind: "label",
    definitions: "shared",
    affectedByDateRange: true,
    definition: "The Sunday that closes the week, written YYYY-MM-DD.",
    source: NOT_APPLICABLE,
    population: NOT_APPLICABLE,
    limitations: NONE,
  },
  {
    file: "campaign_weekly_series",
    column: "days_in_range",
    kind: "metadata",
    definitions: "shared",
    affectedByDateRange: true,
    definition:
      "How many of the week's seven days fall inside the selected range. Below 7 for a first or last week the range cuts.",
    source: NOT_APPLICABLE,
    population: NOT_APPLICABLE,
    limitations:
      "A week with fewer than 7 days in range has smaller per-week counts than a full week; compare full weeks only.",
  },
  {
    file: "campaign_weekly_series",
    column: "complete",
    kind: "metadata",
    definitions: "shared",
    affectedByDateRange: true,
    definition:
      "yes for a week wholly inside the range and already over at collection time; no otherwise.",
    source: NOT_APPLICABLE,
    population: NOT_APPLICABLE,
    limitations: NONE,
  },
  ...seriesRows("campaign_weekly_series", "week"),
];

// ---------------------------------------------------------------------------
// The campaign current state
// ---------------------------------------------------------------------------

const snapshot = (
  column: string,
  definition: string,
  source: string,
  limitations: string = NONE,
  population: string = COUNTED_USERS,
  kind: MetricKind = "current_state_snapshot",
): MetricDefinition => ({
  file: "campaign_current_state",
  column,
  kind,
  definitions: "shared",
  affectedByDateRange: false,
  definition,
  source,
  population,
  limitations,
});

const ROLES = [
  ["driver", "DRIVER"],
  ["rider", "RIDER"],
  ["viewer", "VIEWER"],
] as const;

const byRole = (
  prefix: string,
  meaning: (role: string) => string,
  source: string,
  limitations: string,
): MetricDefinition[] =>
  ROLES.map(([suffix, role]) =>
    snapshot(`${prefix}_${suffix}`, meaning(role), source, limitations),
  );

const LAST_SEEN_TOLERANCE =
  "Inferred from the newest session expiry minus the 30-day session lifetime, so accurate to about a day (sessions refresh at most daily). Assumes the deployed session lifetime is still NextAuth's 30-day default.";

const lastSeen = (column: string, definition: string, limitations = "") =>
  snapshot(
    column,
    definition,
    "session.expires, newest per user",
    `${LAST_SEEN_TOLERANCE}${limitations ? ` ${limitations}` : ""}`,
    COUNTED_USERS,
    "estimated",
  );

const CAMPAIGN_CURRENT: MetricDefinition[] = [
  {
    ...snapshot(
      "captured_at_utc",
      "When the export's database reads began, as an ISO 8601 UTC instant. Every number in this file, and in both campaign series files, is as of this moment.",
      NOT_APPLICABLE,
      NONE,
      NOT_APPLICABLE,
      "metadata",
    ),
  },
  snapshot(
    "collection_date_et",
    "The America/New_York calendar date of captured_at_utc.",
    NOT_APPLICABLE,
    NONE,
    NOT_APPLICABLE,
    "metadata",
  ),
  snapshot(
    "definitions_version",
    "The version of the shared metric definitions (src/server/analytics/definitions.ts). Compare two exports only if they carry the same version.",
    NOT_APPLICABLE,
    NONE,
    NOT_APPLICABLE,
    "metadata",
  ),
  snapshot(
    "staff_excluded",
    "ADMIN and MANAGER accounts with an email: the users every other count leaves out.",
    "user.permission",
    NONE,
    "Users with an email and a permission other than USER.",
  ),
  snapshot("counted_users", "Users in the counted population.", "user"),
  snapshot(
    "onboarded_users",
    "Counted users who have finished onboarding.",
    "user.is_onboarded",
  ),
  ...byRole(
    "search_on",
    (role) =>
      `Counted users whose carpool profile is ${role} with status ACTIVE.`,
    "carpool_search.role, carpool_search.status",
    STATUS_IS_A_SWITCH,
  ),
  ...byRole(
    "live_search",
    (role) =>
      `Counted users whose ${role} profile is ACTIVE and whose co-op dates make it live today, by the same rule the match pool uses.`,
    "carpool_search.status, start_date, end_date",
    "Live is judged against today's date when the export ran.",
  ),
  ...byRole(
    "in_carpool",
    (role) =>
      `Counted users with a ${role} profile in a group that has at least one counted DRIVER and one counted RIDER.`,
    "carpool_search.carpoolId, carpool_search.role",
    "A user in a driverless or riderless group is not counted.",
  ),
  snapshot(
    "conversations_with_messages",
    "Conversations of surviving counted requests with at least one message from a counted user.",
    "message, conversation, request",
    "Surviving rows only: deleting a request deletes its conversation.",
    "Conversations of requests between two different counted users.",
  ),
  snapshot(
    "conversations_two_way",
    "Of those, conversations with messages from at least two distinct counted users.",
    "message.userId, conversation, request",
    "Surviving rows only: deleting a request deletes its conversation.",
    "Conversations of requests between two different counted users.",
  ),
  lastSeen(
    "last_seen_under_1_day",
    "Counted users last seen less than one day before collection.",
  ),
  lastSeen("last_seen_1_to_7_days", "Last seen 1 to 7 days before collection."),
  lastSeen(
    "last_seen_7_to_14_days",
    "Last seen 7 to 14 days before collection.",
  ),
  lastSeen(
    "last_seen_14_to_30_days",
    "Last seen 14 to 30 days before collection.",
  ),
  lastSeen(
    "last_seen_lapsed",
    "Counted users whose every session has expired: last seen at least 30 days before collection.",
    "An exact age past 30 days is not recorded.",
  ),
  lastSeen(
    "last_seen_beyond_max_age",
    "Users whose newest session expires further ahead than a 30-day lifetime allows. Should be 0.",
    "A nonzero value means the deployed session lifetime no longer matches the 30-day assumption, and every bucket above is shifted.",
  ),
  snapshot(
    "last_seen_no_session",
    "Counted users with no session row at all.",
    "session",
    "Signing out deletes the session row, and NextAuth deletes an expired one when it is next presented, so this is not the same as never having signed in.",
  ),
];

// ---------------------------------------------------------------------------
// The seven legacy files, unchanged and described as they are
// ---------------------------------------------------------------------------

const legacy = (
  file: string,
  column: string,
  kind: MetricKind,
  definition: string,
  source: string,
  population: string,
  limitations: string,
  affectedByDateRange = false,
): MetricDefinition => ({
  file,
  column,
  kind,
  definitions: "legacy",
  affectedByDateRange,
  definition,
  source,
  population,
  limitations,
});

const LEGACY_WINDOW =
  "Legacy definition: counts from the start of the selected window, not from the beginning, so the same week reads differently in different windows. Blank when unchanged from the previous week. Weeks start on Sunday in the server's timezone.";

const LINE_CHART: MetricDefinition[] = [
  legacy(
    "line_chart",
    "Date",
    "label",
    "The Sunday that opens the week, in the server's timezone, written MMM dd yyyy.",
    NOT_APPLICABLE,
    NOT_APPLICABLE,
    "Sunday-start weeks in the server's timezone, unlike the campaign files' Monday-start America/New_York weeks.",
    true,
  ),
  legacy(
    "line_chart",
    "Users Signed Up",
    "historical_series",
    "Running count of users created from the start of the selected window to the end of the week.",
    "user.dateCreated",
    LEGACY_USERS,
    `${LEGACY_WINDOW} Signup dates on or before 2024-10-21 are an import artifact.`,
    true,
  ),
  legacy(
    "line_chart",
    "Groups",
    "surviving_record_count",
    "Running count of groups with at least one DRIVER and one RIDER, by group creation date, from the start of the selected window.",
    "group.dateCreated",
    "Groups with a DRIVER and a RIDER of any permission, staff included.",
    `${LEGACY_WINDOW} Surviving groups only.`,
    true,
  ),
  legacy(
    "line_chart",
    "Requests",
    "surviving_record_count",
    "Running count of requests, by creation date, from the start of the selected window.",
    "request.dateCreated",
    "Every request, including self-requests and requests to or from staff.",
    `${LEGACY_WINDOW} Surviving requests only: a declined or withdrawn request is deleted.`,
    true,
  ),
  legacy(
    "line_chart",
    "Requests From Current Drivers",
    "surviving_record_count",
    "As Requests, for requests whose sender is a DRIVER today.",
    "request.dateCreated, the sender's carpool_search.role",
    "Every request, as above.",
    `${LEGACY_WINDOW} Classified by the sender's role now, not the role they held when they sent it.`,
    true,
  ),
  legacy(
    "line_chart",
    "Requests From Current Riders",
    "surviving_record_count",
    "As Requests, for requests whose sender is a RIDER today.",
    "request.dateCreated, the sender's carpool_search.role",
    "Every request, as above.",
    `${LEGACY_WINDOW} Classified by the sender's role now, not the role they held when they sent it.`,
    true,
  ),
];

const quadrant = (column: string, status: string, onboarded: string) =>
  legacy(
    "user_counts",
    column,
    "current_state_snapshot",
    `Users of the row's role whose profile status is ${status} and who ${onboarded} onboarding.`,
    "carpool_search.status, carpool_search.role, user.is_onboarded",
    LEGACY_USERS,
    STATUS_IS_A_SWITCH,
  );

const USER_COUNTS: MetricDefinition[] = [
  legacy(
    "user_counts",
    "Type",
    "label",
    "Total, or the role held now: Driver, Rider, Viewer. A user with no profile is a Viewer.",
    "carpool_search.role",
    NOT_APPLICABLE,
    NONE,
  ),
  quadrant("Active Onboarded", "ACTIVE", "have finished"),
  quadrant("Active Not Onboarded", "ACTIVE", "have not finished"),
  quadrant("Inactive Onboarded", "INACTIVE", "have finished"),
  quadrant("Inactive Not Onboarded", "INACTIVE", "have not finished"),
];

const DAYS_FREQUENCY: MetricDefinition[] = [
  legacy(
    "days_frequency",
    "Day",
    "label",
    "The weekday, Sunday first: Su, M, Tu, W, Th, F, S.",
    NOT_APPLICABLE,
    NOT_APPLICABLE,
    NONE,
  ),
  legacy(
    "days_frequency",
    "RiderCount",
    "current_state_snapshot",
    "Riders whose saved schedule includes this weekday.",
    "carpool_search.days_working",
    `${LEGACY_ACTIVE_SEARCHES} Role RIDER.`,
    STATUS_IS_A_SWITCH,
  ),
  legacy(
    "days_frequency",
    "DriverCount",
    "current_state_snapshot",
    "Drivers whose saved schedule includes this weekday.",
    "carpool_search.days_working",
    `${LEGACY_ACTIVE_SEARCHES} Role DRIVER.`,
    STATUS_IS_A_SWITCH,
  ),
];

const DAYS_BY_WEEKDAY: MetricDefinition[] = [
  legacy(
    "days_by_weekday",
    "Day",
    "label",
    "The weekday, Sunday first, then Unspecified for people who selected no weekday.",
    NOT_APPLICABLE,
    NOT_APPLICABLE,
    NONE,
  ),
  legacy(
    "days_by_weekday",
    "Drivers",
    "current_state_snapshot",
    "Drivers available on this weekday; on the Unspecified row, drivers who selected no weekday.",
    "carpool_search.days_working",
    `${LEGACY_ACTIVE_SEARCHES} Role DRIVER.`,
    STATUS_IS_A_SWITCH,
  ),
  legacy(
    "days_by_weekday",
    "Riders",
    "current_state_snapshot",
    "Riders available on this weekday; on the Unspecified row, riders who selected no weekday.",
    "carpool_search.days_working",
    `${LEGACY_ACTIVE_SEARCHES} Role RIDER.`,
    STATUS_IS_A_SWITCH,
  ),
  legacy(
    "days_by_weekday",
    "No Driver",
    "current_state_snapshot",
    "Yes when the day has riders and no driver; blank on the Unspecified row.",
    "Derived from Drivers and Riders",
    `${LEGACY_ACTIVE_SEARCHES}`,
    STATUS_IS_A_SWITCH,
  ),
];

const REQUEST_FUNNEL: MetricDefinition[] = [
  legacy(
    "request_funnel",
    "Stage",
    "label",
    "Requests sent, Requests accepted, Riders in a group.",
    NOT_APPLICABLE,
    NOT_APPLICABLE,
    NONE,
  ),
  legacy(
    "request_funnel",
    "Count (current state)",
    "surviving_record_count",
    "Requests sent: every surviving request. Requests accepted: surviving requests with status ACCEPTED. Riders in a group: RIDER profiles currently in any group.",
    "request.status, carpool_search.carpoolId",
    "Every request and every rider, staff and self-requests included.",
    "A snapshot of surviving rows, not a history: a request and its group are erased when a pair parts, so a stage can exceed the one before it.",
  ),
  legacy(
    "request_funnel",
    "PercentOfPreviousStage",
    "current_state_snapshot",
    "This stage's count as a percentage of the previous stage, to one decimal.",
    "Derived from Count (current state)",
    "As Count (current state).",
    "Blank for the first stage, when the previous stage is empty, and when this stage exceeds the previous one.",
  ),
];

const SUPPLY_POPULATION =
  "Users with an email (staff included) whose DRIVER or RIDER profile is ACTIVE and whose co-op is live today.";

const SUPPLY_BY_CITY: MetricDefinition[] = [
  legacy(
    "supply_by_city",
    "City",
    "label",
    "The home location's city, case-folded and trimmed: the eight cities with most riders, then Unknown (no city) and Other (the rest).",
    "location.city",
    NOT_APPLICABLE,
    "City is free text from the geocoder or the user; spellings that differ beyond case and spacing count as different cities.",
  ),
  legacy(
    "supply_by_city",
    "Drivers",
    "current_state_snapshot",
    "Drivers whose home is in the city.",
    "carpool_search.role, location.city",
    SUPPLY_POPULATION,
    NONE,
  ),
  legacy(
    "supply_by_city",
    "Riders",
    "current_state_snapshot",
    "Riders whose home is in the city.",
    "carpool_search.role, location.city",
    SUPPLY_POPULATION,
    NONE,
  ),
  legacy(
    "supply_by_city",
    "Open Seats",
    "current_state_snapshot",
    "The drivers' remaining seats, summed.",
    "carpool_search.seats_avail",
    SUPPLY_POPULATION,
    "seats_avail is decremented as riders join, so this is seats still free.",
  ),
  legacy(
    "supply_by_city",
    "Riders Per Driver",
    "current_state_snapshot",
    "Riders divided by Drivers, to one decimal.",
    "Derived from Drivers and Riders",
    SUPPLY_POPULATION,
    "Blank when the city has no driver.",
  ),
  legacy(
    "supply_by_city",
    "No Driver",
    "current_state_snapshot",
    "Yes when the city has riders and no driver.",
    "Derived from Drivers and Riders",
    SUPPLY_POPULATION,
    NONE,
  ),
];

const ACTIVE_ROLE =
  "Users with an email (staff included) whose DRIVER or RIDER profile is ACTIVE.";

const QUICK_STATS: MetricDefinition[] = [
  legacy(
    "quick_stats",
    "Total Conversations",
    "surviving_record_count",
    "Every conversation row.",
    "conversation",
    "All conversations, including orphan conversations, self-request threads and staff threads.",
    "Surviving rows only, as of collection.",
  ),
  legacy(
    "quick_stats",
    "Total Conversations With > 1 Message",
    "surviving_record_count",
    "Conversations holding more than one message.",
    "message.conversationId",
    "All conversations, as above.",
    "More than one message is not a reply: one person can send several.",
  ),
  legacy(
    "quick_stats",
    "Avg Messages Per Conversation with > 1 Message",
    "current_state_snapshot",
    "Mean message count over conversations with more than one message.",
    "message.conversationId",
    "All conversations, as above.",
    "0 when there are none.",
  ),
  legacy(
    "quick_stats",
    "Avg Messages",
    "current_state_snapshot",
    "Total messages divided by Total Conversations.",
    "message, conversation",
    "All conversations, as above.",
    "0 when there are no conversations.",
  ),
  legacy(
    "quick_stats",
    "Total Groups",
    "current_state_snapshot",
    "Groups with at least one DRIVER and one RIDER now.",
    "group, carpool_search.role",
    "Groups with a DRIVER and a RIDER of any permission, staff included.",
    NONE,
  ),
  legacy(
    "quick_stats",
    "PercentDriversInGroup",
    "current_state_snapshot",
    "Active drivers who are in a group, as a percentage of active drivers.",
    "carpool_search.carpoolId",
    ACTIVE_ROLE,
    `Blank when there are no active drivers. ${STATUS_IS_A_SWITCH}`,
  ),
  legacy(
    "quick_stats",
    "PercentRidersInGroup",
    "current_state_snapshot",
    "Active riders who are in a group, as a percentage of active riders.",
    "carpool_search.carpoolId",
    ACTIVE_ROLE,
    `Blank when there are no active riders. ${STATUS_IS_A_SWITCH}`,
  ),
  legacy(
    "quick_stats",
    "AverageRidersPerGroup",
    "current_state_snapshot",
    "Active riders in a group divided by Total Groups.",
    "carpool_search.carpoolId",
    ACTIVE_ROLE,
    "Blank when there are no groups. Counts riders in any group, including one with no driver.",
  ),
];

/** Every column of every data file in the export. */
export const METRIC_DEFINITIONS: readonly MetricDefinition[] = [
  ...CAMPAIGN_WEEKLY,
  ...CAMPAIGN_DAILY,
  ...CAMPAIGN_CURRENT,
  ...LINE_CHART,
  ...USER_COUNTS,
  ...DAYS_FREQUENCY,
  ...DAYS_BY_WEEKDAY,
  ...REQUEST_FUNNEL,
  ...SUPPLY_BY_CITY,
  ...QUICK_STATS,
];
