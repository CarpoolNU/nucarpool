import { Prisma } from "@prisma/client";
import {
  DEFAULT_MAX,
  formatOrphans,
  ORPHAN_CHECKS,
  ORPHAN_SAMPLE,
  parseArgs,
  planCounters,
  reconcileCounters,
  type CounterStore,
  type Orphan,
  type OrphanCheck,
  type PostCounters,
} from "./reconcile-community-counters";

/**
 * The counter reconciliation script's decisions, against an in-memory store
 * (SCRUM-789).
 *
 * Pinned here: a dry run writes nothing, `--apply` corrects drift and a second
 * run finds none, a post that moves between the plan and the write is skipped
 * rather than overwritten, the `--max` ceiling refuses before writing, and
 * orphans are reported but never acted on. What MySQL does with the SQL — the
 * `GROUP BY`, the orphan joins, the compare-and-swap — is
 * `reconcile-community-counters.db.test.ts`.
 *
 * Importing the module is safe because it only calls `main()` when run
 * directly.
 */

type MemoryPost = { id: string; voteCount: number; commentCount: number };
type MemoryComment = {
  postId: string;
  deletedAt: Date | null;
  hiddenAt: Date | null;
};

/**
 * An in-memory `community_post` with its votes and comments, counted by the
 * same rule the SQL uses, and a compare-and-swap with the SQL's guard.
 * `writes` counts every mutation, so "wrote nothing" is a number.
 *
 * Orphans are not modelled: finding them is a join, which is the db suite's
 * job. `orphans` returns whatever the test hands it, by check name.
 */
const memoryStore = ({
  posts = [],
  votes = [],
  comments = [],
  orphans = {},
}: {
  posts?: MemoryPost[];
  votes?: { postId: string }[];
  comments?: MemoryComment[];
  orphans?: Record<string, Orphan[]>;
} = {}) => {
  const state = {
    posts: posts.map((post) => ({ ...post })),
    votes: [...votes],
    comments: [...comments],
  };
  const calls = { writes: 0 };

  const actualVotes = (id: string) =>
    state.votes.filter((vote) => vote.postId === id).length;
  const actualComments = (id: string) =>
    state.comments.filter(
      (c) => c.postId === id && c.deletedAt === null && c.hiddenAt === null,
    ).length;

  const store: CounterStore = {
    readCounters: async () =>
      state.posts.map((post) => ({
        id: post.id,
        storedVotes: post.voteCount,
        storedComments: post.commentCount,
        actualVotes: actualVotes(post.id),
        actualComments: actualComments(post.id),
      })),
    findOrphans: async (check: OrphanCheck) => orphans[check.name] ?? [],
    correct: async (drift) => {
      const post = state.posts.find((candidate) => candidate.id === drift.id);
      if (
        !post ||
        post.voteCount !== drift.storedVotes ||
        post.commentCount !== drift.storedComments ||
        actualVotes(post.id) !== drift.actualVotes ||
        actualComments(post.id) !== drift.actualComments
      ) {
        return false;
      }
      calls.writes += 1;
      post.voteCount = drift.actualVotes;
      post.commentCount = drift.actualComments;
      return true;
    },
  };

  return { store, state, calls };
};

const silent = () => {};
const live: Omit<MemoryComment, "postId"> = { deletedAt: null, hiddenAt: null };
const at = new Date("2026-12-01T12:00:00.000Z");

const counters = (overrides: Partial<PostCounters> = {}): PostCounters => ({
  id: "post-1",
  storedVotes: 0,
  storedComments: 0,
  actualVotes: 0,
  actualComments: 0,
  ...overrides,
});

describe("parseArgs", () => {
  it("is a dry run with the default ceiling when given nothing", () => {
    expect(parseArgs([])).toEqual({ apply: false, max: DEFAULT_MAX });
  });

  it("takes --apply and --max", () => {
    expect(parseArgs(["--apply", "--max", "7"])).toEqual({
      apply: true,
      max: 7,
    });
  });

  it.each([["--force"], ["--Apply"], ["--apply=true"], ["--max"]])(
    "throws on %s rather than ignoring it",
    (arg) => {
      expect(() => parseArgs([arg])).toThrow();
    },
  );
});

describe("planCounters", () => {
  it("reports nothing for a post whose counters match", () => {
    expect(
      planCounters([counters({ storedVotes: 3, actualVotes: 3 })]),
    ).toEqual([]);
  });

  it("names each counter that drifted, and only those", () => {
    expect(
      planCounters([
        counters({ id: "votes", storedVotes: 5, actualVotes: 4 }),
        counters({ id: "comments", storedComments: 0, actualComments: 2 }),
        counters({
          id: "both",
          storedVotes: 1,
          actualVotes: 0,
          storedComments: 1,
          actualComments: 0,
        }),
      ]).map(({ id, changed }) => ({ id, changed })),
    ).toEqual([
      { id: "votes", changed: ["voteCount"] },
      { id: "comments", changed: ["commentCount"] },
      { id: "both", changed: ["voteCount", "commentCount"] },
    ]);
  });
});

describe("reconcileCounters", () => {
  const drifted = () =>
    memoryStore({
      posts: [
        { id: "p1", voteCount: 9, commentCount: 1 },
        { id: "p2", voteCount: 1, commentCount: 5 },
        { id: "clean", voteCount: 1, commentCount: 1 },
      ],
      votes: [{ postId: "p1" }, { postId: "p2" }, { postId: "clean" }],
      comments: [
        { postId: "p1", ...live },
        // Hidden and deleted comments are out of the count (SCRUM-806).
        { postId: "p2", ...live, hiddenAt: at },
        { postId: "p2", ...live, deletedAt: at },
        { postId: "p2", ...live },
        { postId: "clean", ...live },
      ],
    });

  it("reports drift on a dry run and writes nothing", async () => {
    const { store, calls } = drifted();
    const lines: string[] = [];

    const result = await reconcileCounters(
      store,
      { apply: false, max: DEFAULT_MAX },
      (line) => lines.push(line),
    );

    expect(result.drift.map((post) => post.id)).toEqual(["p1", "p2"]);
    expect(calls.writes).toBe(0);
    expect(result.afterwards).toBeNull();
    expect(lines).toContain("  drift      p1: vote_count 9 -> 1");
    expect(lines).toContain("  drift      p2: comment_count 5 -> 1");
  });

  it("corrects drift on --apply, and a second run finds none", async () => {
    const { store, state, calls } = drifted();

    const first = await reconcileCounters(
      store,
      { apply: true, max: DEFAULT_MAX },
      silent,
    );
    expect(first.corrected).toEqual(["p1", "p2"]);
    expect(first.afterwards).toEqual([]);
    expect(state.posts).toEqual([
      { id: "p1", voteCount: 1, commentCount: 1 },
      { id: "p2", voteCount: 1, commentCount: 1 },
      { id: "clean", voteCount: 1, commentCount: 1 },
    ]);

    const writesAfterFirst = calls.writes;
    const second = await reconcileCounters(
      store,
      { apply: true, max: DEFAULT_MAX },
      silent,
    );
    expect(second.drift).toEqual([]);
    expect(calls.writes).toBe(writesAfterFirst);
  });

  it("skips a post that moved between the plan and the write", async () => {
    const { store, state } = drifted();
    // A vote lands on p1 after the plan was read, moving both its stored
    // counter and its true count, as the real vote path does.
    const racing: CounterStore = {
      ...store,
      correct: async (drift) => {
        if (drift.id === "p1") {
          state.votes.push({ postId: "p1" });
          state.posts[0].voteCount += 1;
        }
        return store.correct(drift);
      },
    };

    const result = await reconcileCounters(
      racing,
      { apply: true, max: DEFAULT_MAX },
      silent,
    );

    expect(result.skipped).toEqual(["p1"]);
    expect(result.corrected).toEqual(["p2"]);
    expect(state.posts[0].voteCount).toBe(10);
    // The verification pass still sees p1's drift, which is what makes the
    // script exit non-zero and the operator re-run it.
    expect(result.afterwards?.map((post) => post.id)).toEqual(["p1"]);
  });

  it("skips a post whose true count moved without its counter", async () => {
    const { store, state } = drifted();
    const racing: CounterStore = {
      ...store,
      correct: async (drift) => {
        if (drift.id === "p2") {
          // A code path that forgot the counter rule.
          state.comments.push({ postId: "p2", ...live });
        }
        return store.correct(drift);
      },
    };

    const result = await reconcileCounters(
      racing,
      { apply: true, max: DEFAULT_MAX },
      silent,
    );

    expect(result.skipped).toEqual(["p2"]);
    expect(state.posts[1].commentCount).toBe(5);
  });

  it("refuses above --max without writing, even with --apply", async () => {
    const { store, calls } = drifted();

    const result = await reconcileCounters(
      store,
      { apply: true, max: 1 },
      silent,
    );

    expect(result.refused).toBe(true);
    expect(calls.writes).toBe(0);
    expect(result.afterwards).toBeNull();
  });

  it("writes exactly at --max", async () => {
    const { store } = drifted();

    const result = await reconcileCounters(
      store,
      { apply: true, max: 2 },
      silent,
    );

    expect(result.refused).toBe(false);
    expect(result.corrected).toHaveLength(2);
  });

  it("reports orphans and never writes because of them", async () => {
    const orphan = { childId: "c-1", missingParentId: "gone" };
    const { store, calls } = memoryStore({
      posts: [{ id: "p1", voteCount: 0, commentCount: 0 }],
      orphans: { "comment without its post": [orphan] },
    });
    const lines: string[] = [];

    const result = await reconcileCounters(
      store,
      { apply: true, max: DEFAULT_MAX },
      (line) => lines.push(line),
    );

    expect(
      result.orphans.find((f) => f.check.name === "comment without its post")
        ?.orphans,
    ).toEqual([orphan]);
    expect(calls.writes).toBe(0);
    expect(lines).toContain("               c-1 -> missing gone");
    expect(lines).toContain(
      "\nNo counter drift: nothing for --apply to write.",
    );
  });

  it("says there is nothing to do only when there is no drift and no orphan", async () => {
    const lines: string[] = [];
    await reconcileCounters(
      memoryStore({ posts: [{ id: "p1", voteCount: 0, commentCount: 0 }] })
        .store,
      { apply: false, max: DEFAULT_MAX },
      (line) => lines.push(line),
    );
    expect(lines).toContain(
      "\nNothing to do: every counter matches and no orphan was found.",
    );
  });
});

describe("formatOrphans", () => {
  it("prints at most ORPHAN_SAMPLE ids per kind and counts the rest", () => {
    const orphans = Array.from({ length: ORPHAN_SAMPLE + 3 }, (_, i) => ({
      childId: `c-${i}`,
      missingParentId: "gone",
    }));
    const lines = formatOrphans([{ check: ORPHAN_CHECKS[0], orphans }]);

    expect(lines).toHaveLength(1 + ORPHAN_SAMPLE + 1);
    expect(lines[lines.length - 1]).toBe("               ... and 3 more");
  });
});

describe("ORPHAN_CHECKS", () => {
  /**
   * Every relation the Community models declare, read from the generated
   * client's datamodel rather than restated, so a relation added to
   * `schema.prisma` fails this test until the sweep covers it.
   */
  const declaredRelations = () => {
    const models = Prisma.dmmf.datamodel.models;
    const tableOf = (name: string) => {
      const model = models.find((candidate) => candidate.name === name);
      if (!model) {
        throw new Error(`no model ${name}`);
      }
      return model.dbName ?? model.name;
    };
    return models
      .filter((model) => model.name.startsWith("Community"))
      .flatMap((model) =>
        model.fields
          .filter((field) => (field.relationFromFields ?? []).length > 0)
          .map((field) => {
            const scalar = model.fields.find(
              (candidate) => candidate.name === field.relationFromFields?.[0],
            );
            return {
              childTable: model.dbName ?? model.name,
              childColumn: scalar?.dbName ?? scalar?.name,
              parentTable: tableOf(field.type),
            };
          }),
      );
  };

  it("checks every relation a Community model declares", () => {
    const relations = declaredRelations();
    // Guards against the datamodel read silently returning nothing.
    expect(relations.length).toBeGreaterThanOrEqual(11);
    for (const relation of relations) {
      expect(
        ORPHAN_CHECKS.filter(
          (check) =>
            check.childTable === relation.childTable &&
            check.childColumn === relation.childColumn &&
            check.parentTable === relation.parentTable &&
            check.childFilter === undefined,
        ),
      ).toHaveLength(1);
    }
  });

  it("names only plain identifiers, since they are spliced into SQL", () => {
    for (const check of ORPHAN_CHECKS) {
      for (const identifier of [
        check.childTable,
        check.childColumn,
        check.parentTable,
      ]) {
        expect(identifier).toMatch(/^[a-z_]+$/);
      }
    }
  });

  it("gives every check a distinct name", () => {
    const names = ORPHAN_CHECKS.map((check) => check.name);
    expect(new Set(names).size).toBe(names.length);
  });
});
