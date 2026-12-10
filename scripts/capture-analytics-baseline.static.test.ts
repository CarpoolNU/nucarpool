import fs from "fs";
import path from "path";
import {
  READ_ONLY_ANALYTICS_SOURCES,
  READ_ONLY_RULES,
  taggedTemplates,
} from "../src/testing/readOnlySourceRules";

/**
 * The baseline capture is read-only by construction, and this is the
 * construction's check (SCRUM-824, acceptance criterion 1).
 *
 * It reads the source of the script, of the definitions, calendar and shared
 * aggregation modules it builds on, and of the admin campaign export that
 * shares them (SCRUM-829), and fails on anything that could write: a Prisma write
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

// The rules and the file list are shared with nothing else, but live in
// `src/testing/readOnlySourceRules.ts` so the list of read-only files is one
// array a reviewer can find (SCRUM-829 added the shared aggregation module
// and the campaign export to it).
const SOURCES = READ_ONLY_ANALYTICS_SOURCES;
const RULES = READ_ONLY_RULES;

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

  it("finds the SQL templates the analytics reads actually use", () => {
    // Without this, a change to how the queries are spelled could make the
    // in-template rule scan nothing and pass vacuously. The script's own
    // queries moved to `aggregates.ts` (SCRUM-829), so that is where to look.
    const shared = fs.readFileSync(
      path.join(ROOT, "src/server/analytics/aggregates.ts"),
      "utf8",
    );
    expect(taggedTemplates(shared).length).toBeGreaterThanOrEqual(8);
    expect(taggedTemplates(shared).join("\n")).toMatch(/\bSELECT\b/);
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
