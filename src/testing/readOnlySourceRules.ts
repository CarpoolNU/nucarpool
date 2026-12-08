/**
 * The read-only source rules for the analytics surface (SCRUM-824, widened by
 * SCRUM-829 to the shared aggregation module and the campaign export).
 *
 * A static check, because "this code cannot write" is a property of every
 * path through it, not only the paths a behavioural test drives: a write
 * added behind a flag would pass every test that does not set the flag.
 * `scripts/capture-analytics-baseline.static.test.ts` applies these to every
 * file in `READ_ONLY_ANALYTICS_SOURCES` and proves each rule fires on a
 * known-bad sample.
 *
 * Test support only; imported by no production module.
 */

/** Every file that must contain no write path, from the repository root. */
export const READ_ONLY_ANALYTICS_SOURCES = [
  "scripts/capture-analytics-baseline.ts",
  "src/server/analytics/definitions.ts",
  "src/server/analytics/easternCalendar.ts",
  "src/server/analytics/aggregates.ts",
  "src/server/analytics/campaign.ts",
  // The admin report export (SCRUM-832): the legacy dashboard reads it runs
  // in one transaction with the campaign reads, and the collector itself.
  "src/server/analytics/dashboardLegacy.ts",
  "src/server/analytics/reportDataset.ts",
] as const;

const PRISMA_WRITE_METHODS = [
  "create",
  "createMany",
  "update",
  "updateMany",
  "upsert",
  "delete",
  "deleteMany",
];

/** The only delegate methods a read-only caller may use. */
const PRISMA_READ_METHODS = new Set([
  "findMany",
  "findFirst",
  "findUnique",
  "count",
  "aggregate",
  "groupBy",
]);

const SQL_WRITE_KEYWORDS = [
  "INSERT",
  "UPDATE",
  "DELETE",
  "REPLACE",
  "ALTER",
  "DROP",
  "TRUNCATE",
  "CREATE",
];

export type Rule = { name: string; find: (source: string) => string[] };

const matches = (source: string, pattern: RegExp): string[] =>
  [...source.matchAll(pattern)].map((match) => match[0]);

/** The text of every tagged template literal: `$queryRaw\`...\``, `Prisma.sql\`...\``. */
export const taggedTemplates = (source: string): string[] =>
  [
    ...source.matchAll(
      /(?:\$queryRaw|Prisma\.sql)\s*(?:<[^`]*?>)?\s*`([^`]*)`/g,
    ),
  ].map((match) => match[1]);

export const READ_ONLY_RULES: Rule[] = [
  {
    name: "a Prisma write method",
    find: (source) =>
      matches(
        source,
        new RegExp(`\\.\\s*(?:${PRISMA_WRITE_METHODS.join("|")})\\s*\\(`, "g"),
      ),
  },
  {
    name: "a delegate method outside the read allow-list",
    // `prisma.<model>.<method>(` and the transaction client's `tx.<model>.`.
    find: (source) =>
      [...source.matchAll(/\b(?:prisma|tx)\.(\w+)\.(\w+)\s*\(/g)]
        .filter((match) => !PRISMA_READ_METHODS.has(match[2]))
        .map((match) => match[0]),
  },
  {
    name: "a raw execute",
    find: (source) => matches(source, /\$executeRaw\w*/g),
  },
  {
    name: "an unsafe raw query",
    find: (source) => matches(source, /\$queryRawUnsafe|Prisma\.raw\s*\(\s*`/g),
  },
  {
    name: "a write statement anywhere in the file",
    // Upper case, as every statement in this repository is written. Lower
    // case would match ordinary prose ("update", "create").
    find: (source) =>
      matches(
        source,
        new RegExp(`\\b(?:${SQL_WRITE_KEYWORDS.join("|")})\\b`, "g"),
      ),
  },
  {
    name: "a write statement inside a SQL template, in any case",
    find: (source) =>
      taggedTemplates(source).flatMap((sql) =>
        matches(
          sql,
          new RegExp(`\\b(?:${SQL_WRITE_KEYWORDS.join("|")})\\b`, "gi"),
        ),
      ),
  },
  {
    name: "a table SCRUM-636 keeps out of admin reach",
    find: (source) => matches(source, /carpool_?pairing|message_?contact/gi),
  },
];
