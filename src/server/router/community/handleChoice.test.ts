import type { CommunityServices } from "../../community/composition";
import { BudgetService } from "../../community/budget/service";
import { BUDGET_RULES, budgetWindowStart } from "../../community/budget/policy";
import { FakeCommunityHost } from "../../community/host/fakeHost";
import { ProfileService } from "../../community/identity/service";
import { FakeBudgetRepository } from "../../community/testing/fakeBudgetRepository";
import { FakeProfileRepository } from "../../community/testing/fakeProfileRepository";
import type { CommunityBudgetAction } from "@prisma/client";
import type { Context } from "../context";
import { communityRouter } from "./index";

/**
 * Claiming a handle by choice, through the router (SCRUM-867).
 *
 * **Driven through the router, as `searchBudget.test.ts` is**, because what
 * matters here lives in two places a service test cannot see: the input
 * schema, which decides what a client can send at all, and the budget
 * middleware, which decides which bucket a call is charged to.
 *
 * The caller is a student with no handle, which is who the gate is for.
 */

const STUDENT_ID = "student-user";

/** The pseudonym the scripted random source always draws. */
const DRAWN = "AmberAcorn10";

const contextFor = () => {
  const profileRepo = new FakeProfileRepository();
  const host = new FakeCommunityHost()
    .withAccount(STUDENT_ID)
    .withNames(STUDENT_ID, { preferredName: "José", name: "José Ortiz" });
  const budgetRepo = new FakeBudgetRepository();

  const community: Pick<CommunityServices, "profiles" | "budgets"> = {
    // Every draw is zero: the first adjective, the first noun, and 10.
    profiles: new ProfileService(profileRepo, host, () => 0),
    budgets: new BudgetService(budgetRepo, host),
  };

  const ctx = {
    session: { user: { id: STUDENT_ID, permission: "USER" } },
    community,
  } as unknown as Context;

  const spent = (action: CommunityBudgetAction) =>
    budgetRepo.countFor(
      STUDENT_ID,
      action,
      budgetWindowStart(host.now(), BUDGET_RULES[action].windowMs),
    );

  return { caller: communityRouter.createCaller(ctx), spent, profileRepo };
};

describe("profiles.handleChoices", () => {
  it("previews the first name the server derives and a pseudonym", async () => {
    const { caller } = contextFor();

    await expect(caller.profiles.handleChoices()).resolves.toEqual({
      firstName: "Jose",
      pseudonym: DRAWN,
    });
  });

  it("charges HANDLE_SUGGEST and never HANDLE_CLAIM", async () => {
    const { caller, spent } = contextFor();

    await caller.profiles.handleChoices();
    await caller.profiles.handleChoices();

    expect(spent("HANDLE_SUGGEST")).toBe(2);
    expect(spent("HANDLE_CLAIM")).toBe(0);
  });

  it("refuses past its own cap, and leaves claiming open", async () => {
    const { caller, spent } = contextFor();
    for (let i = 0; i < BUDGET_RULES.HANDLE_SUGGEST.limit; i++) {
      await caller.profiles.handleChoices();
    }

    await expect(caller.profiles.handleChoices()).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
      message: "You're doing that too often. Try again in an hour.",
    });
    await expect(
      caller.profiles.create({ kind: "pseudonym", handle: DRAWN }),
    ).resolves.toMatchObject({ handle: DRAWN });
    expect(spent("HANDLE_CLAIM")).toBe(1);
  });
});

describe("profiles.create", () => {
  it("claims the derived first name, charging one HANDLE_CLAIM", async () => {
    const { caller, spent, profileRepo } = contextFor();

    await expect(
      caller.profiles.create({ kind: "firstName" }),
    ).resolves.toMatchObject({ handle: "Jose" });
    expect(profileRepo.rows[0]).toMatchObject({
      userId: STUDENT_ID,
      handleNormalized: "jose",
    });
    expect(spent("HANDLE_CLAIM")).toBe(1);
    expect(spent("HANDLE_SUGGEST")).toBe(0);
  });

  it("ignores a handle smuggled into a first-name claim", async () => {
    const { caller, profileRepo } = contextFor();

    // Not a field of the first-name shape, so Zod strips it; the stored
    // handle is the derived one whatever the client adds.
    await caller.profiles.create({
      kind: "firstName",
      handle: "husky_commuter",
    } as unknown as { kind: "firstName" });

    expect(profileRepo.rows.map((row) => row.handle)).toEqual(["Jose"]);
  });

  it("claims a generated pseudonym", async () => {
    const { caller } = contextFor();

    await expect(
      caller.profiles.create({ kind: "pseudonym", handle: "SwiftOtter17" }),
    ).resolves.toMatchObject({ handle: "SwiftOtter17" });
  });

  it("refuses a hand-typed handle sent as a pseudonym, readably", async () => {
    const { caller, profileRepo } = contextFor();

    await expect(
      caller.profiles.create({ kind: "pseudonym", handle: "husky_commuter" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Choose one of the suggested pseudonyms.",
    });
    expect(profileRepo.rows).toEqual([]);
  });

  it.each([
    ["the old shape, a bare handle", { handle: "husky_commuter" }],
    ["an unknown kind", { kind: "typed", handle: "husky_commuter" }],
    ["a pseudonym with no handle", { kind: "pseudonym" }],
  ])("refuses %s at the schema", async (_label, input) => {
    const { caller, profileRepo, spent } = contextFor();

    await expect(
      caller.profiles.create(input as unknown as { kind: "firstName" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(profileRepo.rows).toEqual([]);
    // Parsed before the claim (SCRUM-802), so a malformed call is free.
    expect(spent("HANDLE_CLAIM")).toBe(0);
  });
});
