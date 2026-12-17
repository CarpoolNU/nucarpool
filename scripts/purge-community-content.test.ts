import {
  Prisma,
  type CommunityBudgetAction,
  type CommunityReportStatus,
} from "@prisma/client";
import {
  BUDGET_BATCH,
  budgetCutoff,
  contentCutoff,
  DEFAULT_MAX,
  holdReason,
  noChildren,
  parseArgs,
  planContent,
  POST_CHILDREN,
  purgeCommunity,
  type DeletedComment,
  type DeletedPost,
  type PurgeOutcome,
  type PurgeStore,
  type ReportState,
} from "./purge-community-content";

/**
 * The Community retention purge's decisions, against an in-memory store
 * (SCRUM-790).
 *
 * Pinned here: the window and budget arithmetic, every eligibility rule, a dry
 * run writes nothing, `--apply` deletes exactly the plan and a second plan
 * finds nothing, content that gains a report between the plan and the delete
 * is skipped, the `--max` ceiling refuses before anything is deleted, and the
 * child-table list covers every relation in the schema. What MySQL does with
 * the SQL — the locks, the children-before-parent order, the absence of
 * orphans — is `purge-community-content.db.test.ts`.
 *
 * The boundary tests state their instants as literals rather than deriving
 * them from `RETENTION_DAYS`, so a change to the window fails them, which is
 * the point: the window is a retention commitment, decided on SCRUM-748.
 *
 * Importing the module is safe because it only calls `main()` when run
 * directly.
 */

const NOW = new Date("2026-12-14T12:00:00.000Z");
/** Ninety days before {@link NOW}, written out. */
const CUTOFF = new Date("2026-09-15T12:00:00.000Z");
const OLD = new Date("2026-06-01T00:00:00.000Z");
const RECENT = new Date("2026-12-01T00:00:00.000Z");
const silent = () => {};

type MemoryReport = {
  targetType: "POST" | "COMMENT";
  targetId: string;
  status: CommunityReportStatus;
  dateModified: Date;
};

/**
 * An in-memory Community: posts with their child counts, comments, reports
 * and budget rows. Purges apply {@link holdReason} against the state at the
 * moment they run, as the locked re-check does, so a report added after the
 * plan holds the content back. `writes` counts every mutation, so "wrote
 * nothing" is a number.
 */
const memoryStore = ({
  posts = [],
  comments = [],
  reports = [],
  budget = [],
}: {
  posts?: {
    id: string;
    deletedAt: Date | null;
    votes?: number;
    saves?: number;
  }[];
  comments?: { id: string; postId: string; deletedAt: Date | null }[];
  reports?: MemoryReport[];
  budget?: { action: CommunityBudgetAction; windowStart: Date }[];
} = {}) => {
  const state = {
    posts: posts.map((post) => ({ votes: 0, saves: 0, ...post })),
    comments: [...comments],
    reports: [...reports],
    budget: [...budget],
    writes: 0,
    budgetDeletes: [] as number[],
  };

  const reportsOn = (type: "POST" | "COMMENT", id: string): ReportState[] =>
    state.reports
      .filter((r) => r.targetType === type && r.targetId === id)
      .map(({ status, dateModified }) => ({ status, dateModified }));

  const postReports = (postId: string): ReportState[] => [
    ...reportsOn("POST", postId),
    ...state.comments
      .filter((comment) => comment.postId === postId)
      .flatMap((comment) => reportsOn("COMMENT", comment.id)),
  ];

  const store: PurgeStore = {
    readDeletedPosts: async (cutoff) =>
      state.posts
        .filter((post) => post.deletedAt !== null && post.deletedAt < cutoff)
        .map((post): DeletedPost => ({
          id: post.id,
          deletedAt: post.deletedAt as Date,
          reports: postReports(post.id),
          children: {
            community_post_vote: post.votes,
            community_saved_post: post.saves,
            community_comment: state.comments.filter(
              (comment) => comment.postId === post.id,
            ).length,
          },
        })),
    readDeletedComments: async (cutoff) =>
      state.comments
        .filter(
          (comment) => comment.deletedAt !== null && comment.deletedAt < cutoff,
        )
        .map((comment): DeletedComment => ({
          id: comment.id,
          postId: comment.postId,
          deletedAt: comment.deletedAt as Date,
          reports: reportsOn("COMMENT", comment.id),
        })),
    purgePost: async (id, cutoff): Promise<PurgeOutcome> => {
      const post = state.posts.find((candidate) => candidate.id === id);
      if (!post) {
        return { purged: false, reason: "gone" };
      }
      const reason = holdReason(
        { deletedAt: post.deletedAt, reports: postReports(id) },
        cutoff,
      );
      if (reason !== null) {
        return { purged: false, reason };
      }
      const children = {
        community_post_vote: post.votes,
        community_saved_post: post.saves,
        community_comment: state.comments.filter((c) => c.postId === id).length,
      };
      state.comments = state.comments.filter((c) => c.postId !== id);
      state.posts = state.posts.filter((candidate) => candidate.id !== id);
      state.writes += 1;
      return { purged: true, children };
    },
    purgeComment: async (id, cutoff): Promise<PurgeOutcome> => {
      const comment = state.comments.find((candidate) => candidate.id === id);
      if (!comment) {
        return { purged: false, reason: "gone" };
      }
      const reason = holdReason(
        { deletedAt: comment.deletedAt, reports: reportsOn("COMMENT", id) },
        cutoff,
      );
      if (reason !== null) {
        return { purged: false, reason };
      }
      state.comments = state.comments.filter((c) => c.id !== id);
      state.writes += 1;
      return { purged: true, children: noChildren() };
    },
    countExpiredBudget: async (action, before) =>
      state.budget.filter(
        (row) => row.action === action && row.windowStart < before,
      ).length,
    deleteExpiredBudget: async (action, before, limit) => {
      const doomed = state.budget
        .filter((row) => row.action === action && row.windowStart < before)
        .slice(0, limit);
      state.budget = state.budget.filter((row) => !doomed.includes(row));
      state.writes += 1;
      state.budgetDeletes.push(doomed.length);
      return doomed.length;
    },
  };
  return { store, state };
};

describe("parseArgs", () => {
  it("is a dry run with the default ceiling when given nothing", () => {
    expect(parseArgs([])).toEqual({ apply: false, max: DEFAULT_MAX });
    expect(DEFAULT_MAX).toBe(500);
  });

  it("takes --apply and --max", () => {
    expect(parseArgs(["--apply", "--max", "20"])).toEqual({
      apply: true,
      max: 20,
    });
  });

  it("refuses --force and anything else it does not know", () => {
    expect(() => parseArgs(["--force"])).toThrow("unknown argument: --force");
    expect(() => parseArgs(["--days", "30"])).toThrow("unknown argument");
  });
});

describe("the windows", () => {
  it("puts the content cutoff ninety days before now", () => {
    expect(contentCutoff(NOW)).toEqual(CUTOFF);
  });

  it("keeps an hour-long budget bucket until a day after it ends", () => {
    // Window 2026-12-13T11:00 to 12:00 ended exactly a day ago: kept.
    expect(budgetCutoff("POST_CREATE", NOW)).toEqual(
      new Date("2026-12-13T11:00:00.000Z"),
    );
  });

  it("keeps a day-long budget bucket until a day after it ends", () => {
    // A day bucket starting 2026-12-12T12:00 ends 2026-12-13T12:00, a day
    // ago. An hour-long reading of it would have cleared it a day early.
    expect(budgetCutoff("HANDLE_CLAIM", NOW)).toEqual(
      new Date("2026-12-12T12:00:00.000Z"),
    );
    expect(budgetCutoff("REPORT_CREATE", NOW)).toEqual(
      new Date("2026-12-12T12:00:00.000Z"),
    );
  });
});

describe("holdReason", () => {
  const justBefore = new Date(CUTOFF.getTime() - 1);
  const report = (
    status: CommunityReportStatus,
    dateModified: Date,
  ): ReportState => ({ status, dateModified });

  it("keeps content that is not deleted, however old", () => {
    expect(holdReason({ deletedAt: null, reports: [] }, CUTOFF)).toBe(
      "not-deleted",
    );
  });

  it("deletes content deleted a millisecond before the cutoff", () => {
    expect(holdReason({ deletedAt: justBefore, reports: [] }, CUTOFF)).toBe(
      null,
    );
  });

  it("keeps content deleted at the cutoff itself", () => {
    expect(holdReason({ deletedAt: CUTOFF, reports: [] }, CUTOFF)).toBe(
      "inside-window",
    );
  });

  it("keeps content under an open report, however old both are", () => {
    expect(
      holdReason(
        {
          deletedAt: OLD,
          reports: [report("DISMISSED", OLD), report("OPEN", OLD)],
        },
        CUTOFF,
      ),
    ).toBe("open-report");
  });

  it("keeps content for the window after a report on it was resolved", () => {
    for (const status of ["REVIEWED", "DISMISSED"] as const) {
      expect(
        holdReason(
          { deletedAt: OLD, reports: [report(status, RECENT)] },
          CUTOFF,
        ),
      ).toBe("recently-resolved-report");
      expect(
        holdReason(
          { deletedAt: OLD, reports: [report(status, CUTOFF)] },
          CUTOFF,
        ),
      ).toBe("recently-resolved-report");
    }
  });

  it("deletes content whose reports were all resolved before the window", () => {
    expect(
      holdReason(
        {
          deletedAt: OLD,
          reports: [report("REVIEWED", justBefore), report("DISMISSED", OLD)],
        },
        CUTOFF,
      ),
    ).toBe(null);
  });
});

describe("planContent", () => {
  const post = (id: string, reports: ReportState[] = []): DeletedPost => ({
    id,
    deletedAt: OLD,
    reports,
    children: noChildren(),
  });
  const comment = (id: string, postId: string): DeletedComment => ({
    id,
    postId,
    deletedAt: OLD,
    reports: [],
  });

  it("leaves a purged post's comments to the post's own delete", () => {
    const plan = planContent([post("p1")], [comment("c1", "p1")], CUTOFF);
    expect(plan.posts.map((p) => p.id)).toEqual(["p1"]);
    expect(plan.comments).toEqual([]);
    expect(plan.heldComments).toEqual([]);
  });

  it("judges a held post's deleted comment on its own reports", () => {
    const plan = planContent(
      [post("p1", [{ status: "OPEN", dateModified: OLD }])],
      [comment("c1", "p1"), comment("c2", "live-post")],
      CUTOFF,
    );
    expect(plan.posts).toEqual([]);
    expect(plan.heldPosts).toEqual([
      { item: expect.objectContaining({ id: "p1" }), reason: "open-report" },
    ]);
    expect(plan.comments.map((c) => c.id)).toEqual(["c1", "c2"]);
  });
});

describe("purgeCommunity", () => {
  const scenario = () =>
    memoryStore({
      posts: [
        { id: "old-post", deletedAt: OLD, votes: 2, saves: 1 },
        { id: "reported-post", deletedAt: OLD },
        { id: "fresh-post", deletedAt: RECENT },
        { id: "live-post", deletedAt: null },
      ],
      comments: [
        { id: "on-old-live", postId: "old-post", deletedAt: null },
        { id: "on-old-deleted", postId: "old-post", deletedAt: OLD },
        { id: "old-comment", postId: "live-post", deletedAt: OLD },
        { id: "reported-comment", postId: "live-post", deletedAt: OLD },
        { id: "live-comment", postId: "live-post", deletedAt: null },
      ],
      reports: [
        {
          targetType: "POST",
          targetId: "reported-post",
          status: "OPEN",
          dateModified: OLD,
        },
        {
          targetType: "COMMENT",
          targetId: "reported-comment",
          status: "REVIEWED",
          dateModified: RECENT,
        },
      ],
      budget: [
        { action: "VOTE", windowStart: new Date("2026-12-01T00:00:00.000Z") },
        { action: "VOTE", windowStart: new Date("2026-12-14T11:00:00.000Z") },
        {
          action: "HANDLE_CLAIM",
          windowStart: new Date("2026-12-13T00:00:00.000Z"),
        },
      ],
    });

  it("plans, and on a dry run writes nothing", async () => {
    const { store, state } = scenario();
    const lines: string[] = [];

    const result = await purgeCommunity(
      store,
      { apply: false, max: 500 },
      NOW,
      (line) => lines.push(line),
    );

    expect(result.cutoff).toEqual(CUTOFF);
    expect(result.plan.posts.map((p) => p.id)).toEqual(["old-post"]);
    expect(result.plan.comments.map((c) => c.id)).toEqual(["old-comment"]);
    expect(result.plan.heldPosts).toEqual([
      expect.objectContaining({ reason: "open-report" }),
    ]);
    expect(result.plan.heldComments).toEqual([
      expect.objectContaining({ reason: "recently-resolved-report" }),
    ]);
    // Only the VOTE bucket from 2026-12-01 has expired. The day-long
    // HANDLE_CLAIM bucket that started 2026-12-13 is still inside its grace.
    expect(
      result.budget.filter((entry) => entry.rows > 0).map((e) => e.action),
    ).toEqual(["VOTE"]);
    expect(state.writes).toBe(0);
    expect(result.afterwards).toBeNull();
    expect(lines.join("\n")).toContain(
      "Retention window: 90 days (decided on SCRUM-748).",
    );
    expect(lines.join("\n")).not.toContain("PROVISIONAL");
    expect(lines.join("\n")).toContain(
      "post       old-post: deleted 2026-06-01, with 2 vote(s), 1 save(s), 2 comment(s)",
    );
    expect(lines.join("\n")).toContain("Dry run: nothing deleted.");
  });

  it("on --apply deletes exactly the plan, and a second plan is empty", async () => {
    const { store, state } = scenario();

    const result = await purgeCommunity(
      store,
      { apply: true, max: 500 },
      NOW,
      silent,
    );

    expect(result.purgedPosts).toEqual(["old-post"]);
    expect(result.purgedComments).toEqual(["old-comment"]);
    expect(result.childRows).toEqual({
      community_post_vote: 2,
      community_saved_post: 1,
      community_comment: 2,
    });
    expect(result.skipped).toEqual([]);
    expect(result.budgetDeleted).toBe(1);
    expect(state.posts.map((p) => p.id).sort()).toEqual([
      "fresh-post",
      "live-post",
      "reported-post",
    ]);
    expect(state.comments.map((c) => c.id).sort()).toEqual([
      "live-comment",
      "reported-comment",
    ]);
    expect(state.budget).toHaveLength(2);
    expect(result.afterwards?.posts).toEqual([]);
    expect(result.afterwards?.comments).toEqual([]);

    const again = await purgeCommunity(
      store,
      { apply: true, max: 500 },
      NOW,
      silent,
    );
    expect(again.purgedPosts).toEqual([]);
    expect(again.purgedComments).toEqual([]);
    expect(again.budgetDeleted).toBe(0);
  });

  it("skips content that gains a report between the plan and the delete", async () => {
    const { store, state } = scenario();
    const purgePost = store.purgePost;
    store.purgePost = async (id, cutoff) => {
      state.reports.push({
        targetType: "COMMENT",
        targetId: "on-old-deleted",
        status: "OPEN",
        dateModified: NOW,
      });
      return purgePost(id, cutoff);
    };

    const result = await purgeCommunity(
      store,
      { apply: true, max: 500 },
      NOW,
      silent,
    );

    expect(result.purgedPosts).toEqual([]);
    expect(result.skipped).toEqual([{ id: "old-post", reason: "open-report" }]);
    expect(state.posts.map((p) => p.id)).toContain("old-post");
  });

  it("refuses above --max, deleting nothing at all", async () => {
    const { store, state } = scenario();

    const result = await purgeCommunity(
      store,
      { apply: true, max: 1 },
      NOW,
      silent,
    );

    expect(result.refused).toBe(true);
    expect(state.writes).toBe(0);
    expect(result.afterwards).toBeNull();
  });

  it("reports nothing to do on an empty database", async () => {
    const { store } = memoryStore();
    const lines: string[] = [];

    const result = await purgeCommunity(
      store,
      { apply: true, max: 500 },
      NOW,
      (line) => lines.push(line),
    );

    expect(result.afterwards).toBeNull();
    expect(lines.join("\n")).toContain("Nothing to do");
  });

  it("deletes budget rows in batches until a short batch", async () => {
    const expired = new Date("2026-11-01T00:00:00.000Z");
    const rows = (n: number) =>
      Array.from({ length: n }, () => ({
        action: "SEARCH" as const,
        windowStart: expired,
      }));

    const uneven = memoryStore({ budget: rows(BUDGET_BATCH * 2 + 7) });
    await purgeCommunity(uneven.store, { apply: true, max: 500 }, NOW, silent);
    expect(uneven.state.budgetDeletes).toEqual([BUDGET_BATCH, BUDGET_BATCH, 7]);
    expect(uneven.state.budget).toEqual([]);

    // An exact multiple needs one more, empty, batch to know it is done.
    const exact = memoryStore({ budget: rows(BUDGET_BATCH) });
    await purgeCommunity(exact.store, { apply: true, max: 500 }, NOW, silent);
    expect(exact.state.budgetDeletes).toEqual([BUDGET_BATCH, 0]);
  });
});

describe("POST_CHILDREN", () => {
  /**
   * Every relation in the schema whose parent is `parent`, read from the
   * generated client's datamodel rather than restated, so a relation added to
   * `schema.prisma` fails these tests until the purge deletes it.
   */
  const relationsTo = (parent: string) => {
    const models = Prisma.dmmf.datamodel.models;
    return models.flatMap((model) =>
      model.fields
        .filter(
          (field) =>
            field.type === parent &&
            (field.relationFromFields ?? []).length > 0,
        )
        .map((field) => {
          const scalar = model.fields.find(
            (candidate) => candidate.name === field.relationFromFields?.[0],
          );
          return {
            table: model.dbName ?? model.name,
            column: scalar?.dbName ?? scalar?.name,
          };
        }),
    );
  };

  it("names every table with a relation to a post, by post_id", () => {
    const relations = relationsTo("CommunityPost");
    expect(relations.map((r) => r.table).sort()).toEqual(
      POST_CHILDREN.map((child) => child.table).sort(),
    );
    for (const relation of relations) {
      expect(relation.column).toBe("post_id");
    }
  });

  it("has nothing to do for comments, because nothing relates to one", () => {
    expect(relationsTo("CommunityComment")).toEqual([]);
  });

  it("names only plain identifiers, since they are spliced into SQL", () => {
    for (const child of POST_CHILDREN) {
      expect(child.table).toMatch(/^[a-z_]+$/);
    }
  });
});
