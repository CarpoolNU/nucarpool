import type { CommunityServices } from "../../community/composition";
import { BudgetService } from "../../community/budget/service";
import { BUDGET_RULES, budgetWindowStart } from "../../community/budget/policy";
import { PostService } from "../../community/content/service";
import { FakeCommunityHost } from "../../community/host/fakeHost";
import {
  ProfileService,
  asProfileReader,
} from "../../community/identity/service";
import { FakeBudgetRepository } from "../../community/testing/fakeBudgetRepository";
import {
  FakeCategoryRepository,
  FakePostRepository,
} from "../../community/testing/fakeContentRepositories";
import { FakeProfileRepository } from "../../community/testing/fakeProfileRepository";
import type { Context } from "../context";
import { communityRouter } from "./index";

/**
 * A search is budgeted, and the feed it shares a procedure with is not
 * (SCRUM-809).
 *
 * **Why a read is budgeted at all.** A search is `LIKE '%term%'` over every
 * post's title and body. No index serves a leading wildcard, so with no
 * category chosen each call reads the whole table, and a term that matches
 * nothing reads all of it before answering. The feed is a keyset read that an
 * index can stop at the page limit (SCRUM-788). The two share `posts.list` by design (SCRUM-683), so the budget has
 * to tell them apart by the input rather than by the procedure.
 *
 * **Driven through the router, as `authorWriteTier.test.ts` is**, because a
 * budget lives in middleware: no service test can see whether one is claimed.
 *
 * The caller is a student, with no handle. Search is on the student tier, so
 * a budget that only bound members would leave the tier that can search
 * without one unbounded.
 */

const STUDENT_ID = "student-user";

const contextFor = () => {
  const posts = new FakePostRepository();
  const categories = FakeCategoryRepository.withDefaults();
  const profileRepo = new FakeProfileRepository();
  const host = new FakeCommunityHost().withAccount(STUDENT_ID);
  const budgetRepo = new FakeBudgetRepository();
  const profiles = asProfileReader(profileRepo);

  const community: Pick<CommunityServices, "profiles" | "posts" | "budgets"> = {
    profiles: new ProfileService(profileRepo, host),
    posts: new PostService(posts, categories, profiles, host),
    budgets: new BudgetService(budgetRepo, host),
  };

  const ctx = {
    session: { user: { id: STUDENT_ID, permission: "USER" } },
    community,
  } as unknown as Context;

  const searchesSpent = () =>
    budgetRepo.countFor(
      STUDENT_ID,
      "SEARCH",
      budgetWindowStart(host.now(), BUDGET_RULES.SEARCH.windowMs),
    );

  return { caller: communityRouter.createCaller(ctx), searchesSpent };
};

describe("posts.list with a search term", () => {
  it("charges one search to the SEARCH budget", async () => {
    const { caller, searchesSpent } = contextFor();

    await caller.posts.list({ search: "parking" });

    expect(searchesSpent()).toBe(1);
  });

  it("charges each page of results, since each page runs its own scan", async () => {
    const { caller, searchesSpent } = contextFor();

    await caller.posts.list({ search: "parking" });
    await caller.posts.list({ search: "parking", sort: "top" });

    expect(searchesSpent()).toBe(2);
  });

  it("refuses the search past the cap with TOO_MANY_REQUESTS and a sentence a reader can act on", async () => {
    const { caller } = contextFor();

    for (let i = 0; i < BUDGET_RULES.SEARCH.limit; i++) {
      await caller.posts.list({ search: "parking" });
    }

    await expect(
      caller.posts.list({ search: "parking" }),
    ).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
      message: "You're doing that too often. Try again in an hour.",
    });
  });

  it("keeps the charge for a search that matched nothing, which is the expensive one", async () => {
    const { caller, searchesSpent } = contextFor();

    const result = await caller.posts.list({ search: "zzz-no-such-word" });

    expect(result.posts).toEqual([]);
    expect(searchesSpent()).toBe(1);
  });
});

describe("posts.list without a search term", () => {
  // Each case pairs its zero with a search in the same world, so a SEARCH
  // budget that was never claimed by anything cannot pass these vacuously.
  it.each([
    ["no input", undefined],
    ["no search field", {}],
    ["an empty term", { search: "" }],
    ["a blank term", { search: "   " }],
  ])("charges nothing for %s", async (_label, input) => {
    const { caller, searchesSpent } = contextFor();

    await caller.posts.list(input);
    expect(searchesSpent()).toBe(0);

    await caller.posts.list({ search: "parking" });
    expect(searchesSpent()).toBe(1);
  });

  it("still serves the feed once the search budget is spent", async () => {
    const { caller } = contextFor();

    for (let i = 0; i < BUDGET_RULES.SEARCH.limit; i++) {
      await caller.posts.list({ search: "parking" });
    }
    await expect(
      caller.posts.list({ search: "parking" }),
    ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });

    await expect(caller.posts.list({})).resolves.toHaveProperty("posts");
  });
});
