import fs from "fs";
import path from "path";

/**
 * The baseline capture is read-only by construction, and this is the
 * construction's check (SCRUM-824, acceptance criterion 1).
 *
 * It reads the source of the script and of the definitions and calendar
 * modules it builds on, and fails on anything that could write: a Prisma write
 * method, a raw execute, an unsafe raw query, or a write statement in SQL. It
 * also fails on any mention of the two tables SCRUM-636 keeps out of admin
 * reach. Static, because the property is about every path through the code,
 * not the ones a test happens to drive: a write added behind a flag would pass
 * every behavioural test that does not set it.
 *
 * Each rule is shown to fire on a known-bad sample first, so a pattern that
 * has quietly stopped matching anything fails here instead of passing.
 */

const ROOT = path.resolve(__dirname, "..");

const SOURCES = [
  "scripts/capture-analytics-baseline.ts",
  "src/server/analytics/definitions.ts",
  "src/server/analytics/easternCalendar.ts",
];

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

type Rule = { name: string; find: (source: string) => string[] };

const matches = (source: string, pattern: RegExp): string[] =>
  [...source.matchAll(pattern)].map((match) => match[0]);

/** The text of every tagged template literal: `$queryRaw\`...\``, `Prisma.sql\`...\``. */
const taggedTemplates = (source: string): string[] =>
  [
    ...source.matchAll(
      /(?:\$queryRaw|Prisma\.sql)\s*(?:<[^`]*?>)?\s*`([^`]*)`/g,
    ),
  ].map((match) => match[1]);

const RULES: Rule[] = [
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

describe("the read-only rules fire on what they forbid", () => {
  it.each([
    ["a Prisma write method", "await prisma.user.update({ where: {} });"],
    ["a Prisma write method", "tx.carpoolGroup.deleteMany ( {} )"],
    [
      "a delegate method outside the read allow-list",
      "prisma.user.findFirstOrThrow({})",
    ],
    ["a raw execute", "await prisma.$executeRaw`SELECT 1`;"],
    ["a raw execute", "prisma.$executeRawUnsafe('x')"],
    ["an unsafe raw query", "prisma.$queryRawUnsafe('SELECT 1')"],
    ["a write statement anywhere in the file", "const q = 'DROP TABLE user';"],
    ["a write statement anywhere in the file", "// TRUNCATE everything"],
    [
      "a write statement inside a SQL template, in any case",
      "prisma.$queryRaw`delete from user where 1`",
    ],
    [
      "a write statement inside a SQL template, in any case",
      "Prisma.sql`replace into x values (1)`",
    ],
    [
      "a table SCRUM-636 keeps out of admin reach",
      "prisma.carpoolPairing.count()",
    ],
    ["a table SCRUM-636 keeps out of admin reach", "FROM message_contact"],
    [
      "a table SCRUM-636 keeps out of admin reach",
      "prisma.messageContact.count()",
    ],
  ])("%s: %s", (ruleName, sample) => {
    const rule = RULES.find((candidate) => candidate.name === ruleName)!;
    expect(rule.find(sample)).not.toEqual([]);
  });

  it("finds the SQL templates the script actually uses", () => {
    // Without this, a change to how the script spells its queries could make
    // the in-template rule scan nothing and pass vacuously.
    const script = fs.readFileSync(path.join(ROOT, SOURCES[0]), "utf8");
    expect(taggedTemplates(script).length).toBeGreaterThanOrEqual(4);
    expect(taggedTemplates(script).join("\n")).toMatch(/\bSELECT\b/);
  });
});

describe.each(SOURCES)("%s", (file) => {
  const source = fs.readFileSync(path.join(ROOT, file), "utf8");

  it.each(RULES.map((rule) => [rule.name, rule] as const))(
    "contains no %s",
    (_name, rule) => {
      expect(rule.find(source)).toEqual([]);
    },
  );
});
