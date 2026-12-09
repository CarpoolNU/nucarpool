import type { Trace } from "../adminReportModel";
import type { AdminReportDataset } from "../types";

/**
 * Derived figures for the admin analytics PDF (SCRUM-838, phase 2 of
 * SCRUM-836): the shares and ratios the report prints, computed once, here,
 * rather than inline in a layout.
 *
 * Each figure declares its **numerator, denominator and population**, and is
 * suppressed rather than printed when it has no honest value:
 *
 * - `missing-data`: an input is absent, not a count, or negative;
 * - `mixed-population`: the two sides count different things, such as a
 *   staff-included city total over a staff-excluded user count;
 * - `inconsistent-data`: the inputs contradict each other or a stated
 *   assumption (a share whose part exceeds its whole, last-seen buckets that
 *   do not sum to counted users, a nonzero `last_seen_beyond_max_age`);
 * - `zero-denominator`: there is nothing to take a share of.
 *
 * **Every input traces to its CSV cell.** A quantity is one cell or the sum
 * of several, and a figure carries the traces of both sides, so a test can
 * recompute it from the CSVs of the same export and compare the text.
 *
 * Pure: no clock, no I/O, no external call. Aggregates only, like the
 * dataset it reads.
 */

// ---------------------------------------------------------------------------
// Populations and qualifiers
// ---------------------------------------------------------------------------

/** What a quantity counts, and over which accounts and moment. */
export type Population = {
  unit: "users" | "conversations";
  /** Whether ADMIN and MANAGER accounts are counted. */
  staff: "excluded" | "included";
  timeframe: "current snapshot" | "selected reporting period";
};

/**
 * What a reader must be told about how a number was obtained, beyond its
 * population: `surviving` rows can read lower later; `estimated` values are
 * inferred rather than recorded. A complete count carries neither.
 */
export type Qualifier = "surviving records" | "estimated";

const QUALIFIER_ORDER: readonly Qualifier[] = [
  "surviving records",
  "estimated",
];

export const samePopulation = (a: Population, b: Population) =>
  a.unit === b.unit && a.staff === b.staff && a.timeframe === b.timeframe;

/**
 * The reader-facing labels for a population and its qualifiers, as the
 * design system names them: "Current snapshot, staff excluded, estimated".
 */
export const populationLabel = (
  population: Population,
  qualifiers: readonly Qualifier[],
): string => {
  const parts = [
    population.timeframe,
    `staff ${population.staff}`,
    ...QUALIFIER_ORDER.filter((qualifier) => qualifiers.includes(qualifier)),
  ];
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

// ---------------------------------------------------------------------------
// Quantities: one CSV cell, or the sum of several
// ---------------------------------------------------------------------------

export type Quantity = {
  /** `null` when an input is missing, not a whole number, or negative. */
  value: number | null;
  /** The CSV cells this value is the sum of. */
  traces: readonly Trace[];
  population: Population;
  qualifiers: readonly Qualifier[];
};

/** A count as the dataset holds it, or `null` if it is not one. */
export const countOf = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;

const CURRENT_STATE = "campaign_current_state";

const cell = (column: string): Trace => ({
  stem: CURRENT_STATE,
  column,
  row: 0,
});

export const SNAPSHOT_USERS: Population = {
  unit: "users",
  staff: "excluded",
  timeframe: "current snapshot",
};

export const SNAPSHOT_CONVERSATIONS: Population = {
  unit: "conversations",
  staff: "excluded",
  timeframe: "current snapshot",
};

/** `supply_by_city`: live drivers and riders, staff included. */
export const SNAPSHOT_CITY_SUPPLY: Population = {
  unit: "users",
  staff: "included",
  timeframe: "current snapshot",
};

/** The sum of several current-state cells; missing if any one is. */
const currentSum = (
  dataset: AdminReportDataset,
  read: (current: AdminReportDataset["campaign"]["current"]) => unknown[],
  columns: readonly string[],
  population: Population,
  qualifiers: readonly Qualifier[] = [],
): Quantity => {
  const current = dataset?.campaign?.current;
  const values = current ? read(current).map(countOf) : [null];
  const value = values.some((part) => part === null)
    ? null
    : (values as number[]).reduce((sum, part) => sum + part, 0);
  return { value, traces: columns.map(cell), population, qualifiers };
};

const currentCell = (
  dataset: AdminReportDataset,
  read: (current: AdminReportDataset["campaign"]["current"]) => unknown,
  column: string,
  population: Population,
  qualifiers: readonly Qualifier[] = [],
): Quantity =>
  currentSum(
    dataset,
    (current) => [read(current)],
    [column],
    population,
    qualifiers,
  );

const ESTIMATED: readonly Qualifier[] = ["estimated"];
const SURVIVING: readonly Qualifier[] = ["surviving records"];

/** Every last-seen bucket, which together hold every counted user. */
const LAST_SEEN_ALL = [
  "last_seen_under_1_day",
  "last_seen_1_to_7_days",
  "last_seen_7_to_14_days",
  "last_seen_14_to_30_days",
  "last_seen_lapsed",
  "last_seen_beyond_max_age",
  "last_seen_no_session",
] as const;

/**
 * The quantities the derived figures are built from, each read from the
 * current-state snapshot (staff excluded) with its CSV cells.
 */
export const reportQuantities = (dataset: AdminReportDataset) => ({
  countedUsers: currentCell(
    dataset,
    (c) => c.countedUsers,
    "counted_users",
    SNAPSHOT_USERS,
  ),
  onboardedUsers: currentCell(
    dataset,
    (c) => c.onboardedUsers,
    "onboarded_users",
    SNAPSHOT_USERS,
  ),
  liveDrivers: currentCell(
    dataset,
    (c) => c.liveSearch?.DRIVER,
    "live_search_driver",
    SNAPSHOT_USERS,
  ),
  liveRiders: currentCell(
    dataset,
    (c) => c.liveSearch?.RIDER,
    "live_search_rider",
    SNAPSHOT_USERS,
  ),
  conversationsWithMessages: currentCell(
    dataset,
    (c) => c.conversations?.withMessages,
    "conversations_with_messages",
    SNAPSHOT_CONVERSATIONS,
    SURVIVING,
  ),
  conversationsTwoWay: currentCell(
    dataset,
    (c) => c.conversations?.twoWay,
    "conversations_two_way",
    SNAPSHOT_CONVERSATIONS,
    SURVIVING,
  ),
  // Ages under 7 days: the under-1-day and 1-to-7-day buckets.
  seenWithin7Days: currentSum(
    dataset,
    (c) => [c.lastSeen?.under1Day, c.lastSeen?.days1To7],
    ["last_seen_under_1_day", "last_seen_1_to_7_days"],
    SNAPSHOT_USERS,
    ESTIMATED,
  ),
  // Ages under 30 days: every dated bucket.
  seenWithin30Days: currentSum(
    dataset,
    (c) => [
      c.lastSeen?.under1Day,
      c.lastSeen?.days1To7,
      c.lastSeen?.days7To14,
      c.lastSeen?.days14To30,
    ],
    [
      "last_seen_under_1_day",
      "last_seen_1_to_7_days",
      "last_seen_7_to_14_days",
      "last_seen_14_to_30_days",
    ],
    SNAPSHOT_USERS,
    ESTIMATED,
  ),
  lastSeenAll: currentSum(
    dataset,
    (c) => [
      c.lastSeen?.under1Day,
      c.lastSeen?.days1To7,
      c.lastSeen?.days7To14,
      c.lastSeen?.days14To30,
      c.lastSeen?.lapsed,
      c.lastSeen?.beyondMaxAge,
      c.lastSeen?.noSession,
    ],
    LAST_SEEN_ALL,
    SNAPSHOT_USERS,
    ESTIMATED,
  ),
  lastSeenBeyondMaxAge: currentCell(
    dataset,
    (c) => c.lastSeen?.beyondMaxAge,
    "last_seen_beyond_max_age",
    SNAPSHOT_USERS,
    ESTIMATED,
  ),
});

export type ReportQuantities = ReturnType<typeof reportQuantities>;

// ---------------------------------------------------------------------------
// Wording: exact rounding, and no rounding into a false 0% or 100%
// ---------------------------------------------------------------------------

/**
 * `numerator / denominator` in tenths, rounded half up, in integer
 * arithmetic so no binary fraction decides a boundary.
 */
const tenths = (numerator: number, denominator: number, scale: number) =>
  Math.floor((2 * scale * 10 * numerator + denominator) / (2 * denominator));

const oneDecimal = (value: number) =>
  `${Math.floor(value / 10).toLocaleString("en-US")}.${value % 10}`;

/**
 * A share as printed: "28.3%" to one decimal, "0%" and "100%" only when
 * exact, and "under 0.1%" or "over 99.9%" where rounding would otherwise
 * print a false zero or a false whole. `null` with nothing to share.
 */
export const shareText = (
  numerator: number,
  denominator: number,
): string | null => {
  if (!(denominator > 0) || numerator < 0 || numerator > denominator) {
    return null;
  }
  if (numerator === 0) return "0%";
  if (numerator === denominator) return "100%";
  const value = tenths(numerator, denominator, 100);
  if (value === 0) return "under 0.1%";
  if (value === 1000) return "over 99.9%";
  return `${oneDecimal(value)}%`;
};

/**
 * A ratio as printed: "1.7" to one decimal, "0" only when exact, "under 0.1"
 * where rounding would print a false zero. `null` over zero.
 */
export const ratioText = (
  numerator: number,
  denominator: number,
): string | null => {
  if (!(denominator > 0) || numerator < 0) return null;
  if (numerator === 0) return "0";
  const value = tenths(numerator, denominator, 1);
  return value === 0 ? "under 0.1" : oneDecimal(value);
};

/** Whether a ratio's one-decimal text is exact, so "about" would mislead. */
export const ratioIsExact = (numerator: number, denominator: number) =>
  denominator > 0 && (numerator * 10) % denominator === 0;

// ---------------------------------------------------------------------------
// Derived figures
// ---------------------------------------------------------------------------

export type Suppression =
  | "missing-data"
  | "mixed-population"
  | "inconsistent-data"
  | "zero-denominator";

/** A further precondition: `null` when its input is itself missing. */
export type Check = { holds: boolean | null; reason: string };

export type DerivedFigure = {
  id: string;
  kind: "share" | "ratio";
  numerator: Quantity;
  denominator: Quantity;
  /** The shared population; `null` when the two sides differ. */
  population: Population | null;
  /** Every qualifier of either side, so neither is dropped. */
  qualifiers: readonly Qualifier[];
  /** Numerator over denominator, or `null` when suppressed. */
  value: number | null;
  /** The printed figure, or `null` when suppressed. */
  text: string | null;
  suppressed: Suppression | null;
  /** Why, in a sentence, for a test or a log; never printed. */
  reason: string | null;
};

/**
 * One figure from two quantities. Suppression is decided in a fixed order,
 * most fundamental first: missing data, then mixed populations, then
 * inconsistent inputs, then a zero denominator.
 */
export const derive = (
  id: string,
  kind: DerivedFigure["kind"],
  numerator: Quantity,
  denominator: Quantity,
  checks: readonly Check[] = [],
): DerivedFigure => {
  const qualifiers = QUALIFIER_ORDER.filter(
    (qualifier) =>
      numerator.qualifiers.includes(qualifier) ||
      denominator.qualifiers.includes(qualifier),
  );
  const population = samePopulation(
    numerator.population,
    denominator.population,
  )
    ? numerator.population
    : null;
  const base = { id, kind, numerator, denominator, population, qualifiers };
  const suppress = (
    suppressed: Suppression,
    reason: string,
  ): DerivedFigure => ({
    ...base,
    value: null,
    text: null,
    suppressed,
    reason,
  });

  const n = numerator.value;
  const d = denominator.value;
  if (n === null || d === null || checks.some((c) => c.holds === null)) {
    return suppress("missing-data", "An input is missing or not a count.");
  }
  if (!population) {
    return suppress(
      "mixed-population",
      "The numerator and denominator count different populations.",
    );
  }
  const failed = checks.find((check) => check.holds === false);
  if (failed) return suppress("inconsistent-data", failed.reason);
  if (kind === "share" && n > d) {
    return suppress(
      "inconsistent-data",
      "The part is larger than the whole it is a share of.",
    );
  }
  if (d === 0) {
    return suppress("zero-denominator", "There is nothing to divide by.");
  }

  const text = kind === "share" ? shareText(n, d) : ratioText(n, d);
  return { ...base, value: n / d, text, suppressed: null, reason: null };
};

/**
 * The derived figures the report prints, from one dataset:
 *
 * - `onboardingShare`: onboarded over counted users;
 * - `ridersPerLiveDriver`: riders with a live search per driver with one;
 * - `twoWayConversationShare`: conversations with messages from both people
 *   over conversations with any message (surviving records);
 * - `seenWithin7DaysShare`, `seenWithin30DaysShare`: counted users last seen
 *   within 7 and 30 days over counted users (estimated). Suppressed when the
 *   buckets do not sum to counted users, or when `last_seen_beyond_max_age`
 *   is nonzero: the definitions say every bucket is then shifted.
 *
 * All current snapshot, staff excluded.
 */
export const derivedFigures = (dataset: AdminReportDataset) => {
  const q = reportQuantities(dataset);

  const lastSeenChecks = (): Check[] => {
    const all = q.lastSeenAll.value;
    const counted = q.countedUsers.value;
    const beyond = q.lastSeenBeyondMaxAge.value;
    return [
      {
        holds: all === null || counted === null ? null : all === counted,
        reason: "The last-seen buckets do not sum to counted users.",
      },
      {
        holds: beyond === null ? null : beyond === 0,
        reason:
          "Some sessions expire later than a 30-day lifetime allows, so every last-seen bucket is shifted.",
      },
    ];
  };

  return {
    onboardingShare: derive(
      "onboardingShare",
      "share",
      q.onboardedUsers,
      q.countedUsers,
    ),
    ridersPerLiveDriver: derive(
      "ridersPerLiveDriver",
      "ratio",
      q.liveRiders,
      q.liveDrivers,
    ),
    twoWayConversationShare: derive(
      "twoWayConversationShare",
      "share",
      q.conversationsTwoWay,
      q.conversationsWithMessages,
    ),
    seenWithin7DaysShare: derive(
      "seenWithin7DaysShare",
      "share",
      q.seenWithin7Days,
      q.countedUsers,
      lastSeenChecks(),
    ),
    seenWithin30DaysShare: derive(
      "seenWithin30DaysShare",
      "share",
      q.seenWithin30Days,
      q.countedUsers,
      lastSeenChecks(),
    ),
  };
};

export type ReportDerivedFigures = ReturnType<typeof derivedFigures>;
