import { CommunityBudgetAction } from "@prisma/client";
import { BUDGET_RULES, DAY_MS, HOUR_MS, budgetWindowStart } from "./policy";

describe("budgetWindowStart", () => {
  it("floors to the start of the hour bucket", () => {
    expect(
      budgetWindowStart(new Date("2026-02-01T13:47:12.345Z"), HOUR_MS),
    ).toEqual(new Date("2026-02-01T13:00:00.000Z"));
  });

  it("returns a boundary instant unchanged", () => {
    const boundary = new Date("2026-02-01T13:00:00.000Z");
    expect(budgetWindowStart(boundary, HOUR_MS)).toEqual(boundary);
  });

  it("floors a 24h window to midnight UTC, not a rolling day", () => {
    expect(
      budgetWindowStart(new Date("2026-02-01T23:59:59.999Z"), DAY_MS),
    ).toEqual(new Date("2026-02-01T00:00:00.000Z"));
  });

  it("puts two instants in the same hour in the same bucket", () => {
    const a = budgetWindowStart(new Date("2026-02-01T13:00:00.000Z"), HOUR_MS);
    const b = budgetWindowStart(new Date("2026-02-01T13:59:59.999Z"), HOUR_MS);
    expect(a).toEqual(b);
  });
});

describe("BUDGET_RULES", () => {
  // Iterates the generated enum rather than a hand-kept list, which is how
  // this test once missed CONTENT_EDIT and CONTENT_DELETE: a list written
  // when the enum had six members kept passing after it grew to eight.
  it("carries a positive limit and window for every action in the enum", () => {
    const actions = Object.values(CommunityBudgetAction);
    expect(actions.length).toBeGreaterThan(0);
    for (const action of actions) {
      expect(BUDGET_RULES[action].limit).toBeGreaterThan(0);
      expect(BUDGET_RULES[action].windowMs).toBeGreaterThan(0);
    }
  });

  // Literal numbers, never read back from BUDGET_RULES, so changing a limit
  // fails here until the expectation is edited on purpose (SCRUM-746). One
  // `toEqual` on the whole table also fails on an entry added or removed.
  it("holds exactly the limits currently decided", () => {
    expect(BUDGET_RULES).toEqual({
      HANDLE_CLAIM: { limit: 5, windowMs: 24 * 60 * 60 * 1000 },
      POST_CREATE: { limit: 10, windowMs: 60 * 60 * 1000 },
      COMMENT_CREATE: { limit: 60, windowMs: 60 * 60 * 1000 },
      VOTE: { limit: 200, windowMs: 60 * 60 * 1000 },
      SAVE: { limit: 200, windowMs: 60 * 60 * 1000 },
      REPORT_CREATE: { limit: 20, windowMs: 24 * 60 * 60 * 1000 },
      CONTENT_EDIT: { limit: 60, windowMs: 60 * 60 * 1000 },
      CONTENT_DELETE: { limit: 60, windowMs: 60 * 60 * 1000 },
      SEARCH: { limit: 120, windowMs: 60 * 60 * 1000 },
      HANDLE_SUGGEST: { limit: 30, windowMs: 60 * 60 * 1000 },
    });
  });

  it("states its window constants in milliseconds", () => {
    expect(HOUR_MS).toBe(3_600_000);
    expect(DAY_MS).toBe(86_400_000);
  });
});
