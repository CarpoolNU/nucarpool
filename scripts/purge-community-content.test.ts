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
  planReports,
  POST_CHILDREN,
  purgeCommunity,
  REPORT_RETENTION_MONTHS,
  reportAction,
  reportCutoff,
  removedAt,
  type AgedReport,
  type PurgeOutcome,
  type PurgeStore,
  type RemovedComment,
  type RemovedPost,
  type ReportOutcome,
  type ReportState,
} from "./purge-community-content";

/**
 * The Community retention purge's decisions, against an in-memory store
 * (SCRUM-790, SCRUM-869).
 *
 * Pinned here: the window and budget arithmetic, every eligibility rule for
 * deleted content, hidden content and reports, a dry
 * run writes nothing, `--apply` deletes exactly the plan and a second plan
 * finds nothing, content that gains a report between the plan and the delete
 * is skipped, the `--max` ceiling refuses before anything is deleted, and the
 * child-table list covers every relation in the schema. What MySQL does with
 * the SQL — the locks, the children-before-parent order, the absence of
 * orphans — is `purge-community-content.db.test.ts`.
 *
 * The boundary tests state their instants as literals rather than deriving
 * them from `RETENTION_DAYS` or `REPORT_RETENTION_MONTHS`, so a change to a
 * window fails them, which is the point: the windows are retention
 * commitments, decided on SCRUM-748.
 *
 * Importing the module is safe because it only calls `main()` when run
 * directly.
 */

const NOW = new Date("2026-12-14T12:00:00.000Z");
/** Ninety days before {@link NOW}, written out. */
const CUTOFF = new Date("2026-09-15T12:00:00.000Z");
const OLD = new Date("2026-06-01T00:00:00.000Z");
const RECENT = new Date("2026-12-01T00:00:00.000Z");
/** Twelve calendar months before {@link NOW}, written out. */
const REPORT_CUTOFF = new Date("2025-12-14T12:00:00.000Z");
/** Resolved long enough ago that a report is past its window. */
const ANCIENT = new Date("2025-06-01T00:00:00.000Z");
const silent = () => {};

type MemoryReport = {
  id?: string;
  targetType: "POST" | "COMMENT";
  targetId: string;
  status: CommunityReportStatus;
  dateModified: Date;
  /** Whether `content_snapshot`, `message` or `review_note` is set. */
  hasText?: boolean;
};

/**
 * An in-memory Community: posts with their child counts, comments, reports
 * and budget rows. Purges apply {@link holdReason} and {@link reportAction}
 * against the state at the moment they run, as the locked re-check and the
 * guarded statements do, so a report added after the plan holds the content
 * back. `writes` counts every mutation, so "wrote nothing" is a number.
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
    hiddenAt?: Date | null;
    votes?: number;
    saves?: number;
  }[];
  comments?: {
    id: string;
    postId: string;
    deletedAt: Date | null;
    hiddenAt?: Date | null;
  }[];
  reports?: MemoryReport[];
  budget?: { action: CommunityBudgetAction; windowStart: Date }[];
} = {}) => {
  const state = {
    posts: posts.map((post) => ({
      votes: 0,
      saves: 0,
      hiddenAt: null,
      ...post,
    })),
    comments: comments.map((comment) => ({ hiddenAt: null, ...comment })),
    reports: reports.map((report, n) => ({
      id: `report-${n}`,
      hasText: true,
      ...report,
    })),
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

  const removedBefore = (
    row: { deletedAt: Date | null; hiddenAt: Date | null },
    cutoff: Date,
  ) => {
    const removed = removedAt(row);
    return removed !== null && removed < cutoff;
  };

  const targetExists = (report: MemoryReport) =>
    report.targetType === "POST"
      ? state.posts.some((post) => post.id === report.targetId)
      : state.comments.some((comment) => comment.id === report.targetId);

  const aged = (report: (typeof state.reports)[number]): AgedReport => ({
    id: report.id,
    status: report.status,
    dateModified: report.dateModified,
    targetExists: targetExists(report),
    hasText: report.hasText,
  });

  const store: PurgeStore = {
    readRemovedPosts: async (cutoff) =>
      state.posts
        .filter((post) => removedBefore(post, cutoff))
        .map((post): RemovedPost => ({
          id: post.id,
          deletedAt: post.deletedAt,
          hiddenAt: post.hiddenAt,
          reports: postReports(post.id),
          children: {
            community_post_vote: post.votes,
            community_saved_post: post.saves,
            community_comment: state.comments.filter(
              (comment) => comment.postId === post.id,
            ).length,
          },
        })),
    readRemovedComments: async (cutoff) =>
      state.comments
        .filter((comment) => removedBefore(comment, cutoff))
        .map((comment): RemovedComment => ({
          id: comment.id,
          postId: comment.postId,
          deletedAt: comment.deletedAt,
          hiddenAt: comment.hiddenAt,
          reports: reportsOn("COMMENT", comment.id),
        })),
    purgePost: async (id, cutoff): Promise<PurgeOutcome> => {
      const post = state.posts.find((candidate) => candidate.id === id);
      if (!post) {
        return { purged: false, reason: "gone" };
      }
      const reason = holdReason({ ...post, reports: postReports(id) }, cutoff);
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
        { ...comment, reports: reportsOn("COMMENT", id) },
        cutoff,
      );
      if (reason !== null) {
        return { purged: false, reason };
      }
      state.comments = state.comments.filter((c) => c.id !== id);
      state.writes += 1;
      return { purged: true, children: noChildren() };
    },
    readAgedReports: async (cutoff) =>
      state.reports.filter((report) => report.dateModified < cutoff).map(aged),
    purgeReport: async (id, cutoff): Promise<ReportOutcome> => {
      const report = state.reports.find((candidate) => candidate.id === id);
      if (!report) {
        return "unchanged";
      }
      const action = reportAction(aged(report), cutoff);
      if (action === "delete") {
        state.reports = state.reports.filter((r) => r.id !== id);
        state.writes += 1;
        return "deleted";
      }
      if (action === "clear") {
        report.hasText = false;
        state.writes += 1;
        return "cleared";
      }
      return "unchanged";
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

describe("removedAt", () => {
  it("is the earlier of the delete and the hide", () => {
    expect(removedAt({ deletedAt: RECENT, hiddenAt: OLD })).toEqual(OLD);
    expect(removedAt({ deletedAt: OLD, hiddenAt: RECENT })).toEqual(OLD);
  });

  it("is whichever one happened, when only one did", () => {
    expect(removedAt({ deletedAt: OLD, hiddenAt: null })).toEqual(OLD);
    expect(removedAt({ deletedAt: null, hiddenAt: OLD })).toEqual(OLD);
  });

  it("is null for content that is neither deleted nor hidden", () => {
    expect(removedAt({ deletedAt: null, hiddenAt: null })).toBeNull();
  });
});

describe("holdReason", () => {
  const justBefore = new Date(CUTOFF.getTime() - 1);
  const report = (
    status: CommunityReportStatus,
    dateModified: Date,
  ): ReportState => ({ status, dateModified });
  const deleted = (at: Date, reports: ReportState[] = []) => ({
    deletedAt: at,
    hiddenAt: null,
    reports,
  });
  const hidden = (at: Date, reports: ReportState[] = []) => ({
    deletedAt: null,
    hiddenAt: at,
    reports,
  });

  it("keeps content that is neither deleted nor hidden, however old", () => {
    expect(
      holdReason({ deletedAt: null, hiddenAt: null, reports: [] }, CUTOFF),
    ).toBe("not-removed");
  });

  it("deletes content deleted a millisecond before the cutoff", () => {
    expect(holdReason(deleted(justBefore), CUTOFF)).toBe(null);
  });

  it("keeps content deleted at the cutoff itself", () => {
    expect(holdReason(deleted(CUTOFF), CUTOFF)).toBe("inside-window");
  });

  it("deletes content hidden a millisecond before the cutoff", () => {
    expect(holdReason(hidden(justBefore), CUTOFF)).toBe(null);
  });

  it("keeps content hidden at the cutoff itself", () => {
    expect(holdReason(hidden(CUTOFF), CUTOFF)).toBe("inside-window");
  });

  it("starts the clock at the hide when the author deleted it later", () => {
    // Hidden before the window, deleted inside it: gone since the hide.
    expect(
      holdReason(
        { deletedAt: RECENT, hiddenAt: justBefore, reports: [] },
        CUTOFF,
      ),
    ).toBe(null);
  });

  it("starts the clock at the delete when a moderator hid it later", () => {
    expect(
      holdReason(
        { deletedAt: justBefore, hiddenAt: RECENT, reports: [] },
        CUTOFF,
      ),
    ).toBe(null);
  });

  it("keeps content under an open report, however old both are", () => {
    for (const content of [deleted, hidden]) {
      expect(
        holdReason(
          content(OLD, [report("DISMISSED", OLD), report("OPEN", OLD)]),
          CUTOFF,
        ),
      ).toBe("open-report");
    }
  });

  it("keeps content for the window after a report on it was resolved", () => {
    for (const content of [deleted, hidden]) {
      for (const status of ["REVIEWED", "DISMISSED"] as const) {
        expect(holdReason(content(OLD, [report(status, RECENT)]), CUTOFF)).toBe(
          "recently-resolved-report",
        );
        expect(holdReason(content(OLD, [report(status, CUTOFF)]), CUTOFF)).toBe(
          "recently-resolved-report",
        );
      }
    }
  });

  it("deletes content whose reports were all resolved before the window", () => {
    for (const content of [deleted, hidden]) {
      expect(
        holdReason(
          content(OLD, [
            report("REVIEWED", justBefore),
            report("DISMISSED", OLD),
          ]),
          CUTOFF,
        ),
      ).toBe(null);
    }
  });

  it("keeps content a dismissal restored, whatever its reports say", () => {
    // `DISMISS` clears `hiddenAt`, so restored content is live content.
    expect(
      holdReason(
        {
          deletedAt: null,
          hiddenAt: null,
          reports: [report("DISMISSED", OLD)],
        },
        CUTOFF,
      ),
    ).toBe("not-removed");
  });
});

describe("planContent", () => {
  const post = (id: string, reports: ReportState[] = []): RemovedPost => ({
    id,
    deletedAt: OLD,
    hiddenAt: null,
    reports,
    children: noChildren(),
  });
  const comment = (id: string, postId: string): RemovedComment => ({
    id,
    postId,
    deletedAt: OLD,
    hiddenAt: null,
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

describe("the report window", () => {
  it("is twelve months", () => {
    expect(REPORT_RETENTION_MONTHS).toBe(12);
  });

  it("puts the report cutoff twelve calendar months before now", () => {
    expect(reportCutoff(NOW)).toEqual(REPORT_CUTOFF);
  });

  it("keeps the time of day across a leap day", () => {
    // Calendar months, not a millisecond count: `365 * DAY_MS` would land a
    // day out across 2024-02-29.
    expect(reportCutoff(new Date("2025-03-01T08:30:00.000Z"))).toEqual(
      new Date("2024-03-01T08:30:00.000Z"),
    );
  });

  it("does not mutate the date it is given", () => {
    const now = new Date(NOW.getTime());
    reportCutoff(now);
    expect(now).toEqual(NOW);
  });
});

describe("reportAction", () => {
  const justBefore = new Date(REPORT_CUTOFF.getTime() - 1);
  const aged = (overrides: Partial<AgedReport>): AgedReport => ({
    id: "r1",
    status: "DISMISSED",
    dateModified: justBefore,
    targetExists: false,
    hasText: true,
    ...overrides,
  });

  it("keeps an open report, however old", () => {
    expect(
      reportAction(
        aged({ status: "OPEN", dateModified: ANCIENT }),
        REPORT_CUTOFF,
      ),
    ).toBe("open-report");
  });

  it("keeps a report resolved at the cutoff itself", () => {
    for (const status of ["REVIEWED", "DISMISSED"] as const) {
      expect(
        reportAction(
          aged({ status, dateModified: REPORT_CUTOFF }),
          REPORT_CUTOFF,
        ),
      ).toBe("inside-window");
    }
  });

  it("deletes a report resolved a millisecond before the cutoff whose target is gone", () => {
    for (const status of ["REVIEWED", "DISMISSED"] as const) {
      expect(reportAction(aged({ status }), REPORT_CUTOFF)).toBe("delete");
    }
  });

  it("clears, rather than deletes, a dismissed report whose target still exists", () => {
    expect(reportAction(aged({ targetExists: true }), REPORT_CUTOFF)).toBe(
      "clear",
    );
  });

  it("clears a reviewed report whose target still waits to be purged", () => {
    expect(
      reportAction(
        aged({ status: "REVIEWED", targetExists: true }),
        REPORT_CUTOFF,
      ),
    ).toBe("clear");
  });

  it("does nothing to a cleared report whose target still exists", () => {
    expect(
      reportAction(aged({ targetExists: true, hasText: false }), REPORT_CUTOFF),
    ).toBe(null);
  });

  it("deletes a cleared report once its target is gone", () => {
    expect(reportAction(aged({ hasText: false }), REPORT_CUTOFF)).toBe(
      "delete",
    );
  });
});

describe("planReports", () => {
  it("sorts reports into delete, clear and held, and lists no cleared live one", () => {
    const report = (
      id: string,
      overrides: Partial<AgedReport>,
    ): AgedReport => ({
      id,
      status: "DISMISSED",
      dateModified: ANCIENT,
      targetExists: false,
      hasText: true,
      ...overrides,
    });

    const plan = planReports(
      [
        report("gone", {}),
        report("live", { targetExists: true }),
        report("cleared", { targetExists: true, hasText: false }),
        report("open", { status: "OPEN" }),
      ],
      REPORT_CUTOFF,
    );

    expect(plan.delete.map((r) => r.id)).toEqual(["gone"]);
    expect(plan.clear.map((r) => r.id)).toEqual(["live"]);
    expect(plan.held).toEqual([
      { item: expect.objectContaining({ id: "open" }), reason: "open-report" },
    ]);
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
        { id: "hidden-post", deletedAt: null, hiddenAt: OLD },
        { id: "fresh-hidden-post", deletedAt: null, hiddenAt: RECENT },
      ],
      comments: [
        { id: "on-old-live", postId: "old-post", deletedAt: null },
        { id: "on-old-deleted", postId: "old-post", deletedAt: OLD },
        { id: "old-comment", postId: "live-post", deletedAt: OLD },
        { id: "reported-comment", postId: "live-post", deletedAt: OLD },
        { id: "live-comment", postId: "live-post", deletedAt: null },
        {
          id: "hidden-comment",
          postId: "live-post",
          deletedAt: null,
          hiddenAt: OLD,
        },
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
        // Past the report window, target long since purged: deleted.
        {
          id: "expired-gone",
          targetType: "POST",
          targetId: "purged-long-ago",
          status: "REVIEWED",
          dateModified: ANCIENT,
        },
        // Past the report window, target live: cleared, row kept.
        {
          id: "expired-live",
          targetType: "POST",
          targetId: "live-post",
          status: "DISMISSED",
          dateModified: ANCIENT,
        },
        // Past the report window, target purged by this very run: planned
        // as a clear, deleted instead.
        {
          id: "expired-on-old",
          targetType: "POST",
          targetId: "old-post",
          status: "DISMISSED",
          dateModified: ANCIENT,
        },
        // Open and old: held, however old.
        {
          id: "stale-open",
          targetType: "COMMENT",
          targetId: "live-comment",
          status: "OPEN",
          dateModified: ANCIENT,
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
    expect(result.reportCutoff).toEqual(REPORT_CUTOFF);
    expect(result.plan.posts.map((p) => p.id)).toEqual([
      "old-post",
      "hidden-post",
    ]);
    expect(result.plan.comments.map((c) => c.id)).toEqual([
      "old-comment",
      "hidden-comment",
    ]);
    expect(result.reports.delete.map((r) => r.id)).toEqual(["expired-gone"]);
    expect(result.reports.clear.map((r) => r.id)).toEqual([
      "expired-live",
      "expired-on-old",
    ]);
    expect(result.reports.held).toEqual([
      {
        item: expect.objectContaining({ id: "stale-open" }),
        reason: "open-report",
      },
    ]);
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
    const printed = lines.join("\n");
    expect(printed).toContain(
      "Retention windows (decided on SCRUM-748): content 90 days, reports 12 months.",
    );
    expect(printed).not.toContain("PROVISIONAL");
    expect(printed).toContain(
      "post       old-post: deleted 2026-06-01, with 2 vote(s), 1 save(s), 2 comment(s)",
    );
    expect(printed).toContain(
      "post       hidden-post: hidden 2026-06-01, with 0 vote(s), 0 save(s), 0 comment(s)",
    );
    expect(printed).toContain(
      "report     expired-gone: REVIEWED 2025-06-01, target gone, delete",
    );
    expect(printed).toContain(
      "report     expired-live: DISMISSED 2025-06-01, target exists, clear text",
    );
    expect(printed).toContain("held report stale-open: open-report");
    expect(printed).toContain(
      "2 post(s) and 2 comment(s) to delete; 1 post(s) and 1 comment(s) held. " +
        "1 report(s) to delete and 2 to clear; 1 held.",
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

    expect(result.purgedPosts).toEqual(["old-post", "hidden-post"]);
    expect(result.purgedComments).toEqual(["old-comment", "hidden-comment"]);
    expect(result.deletedReports).toEqual(["expired-gone", "expired-on-old"]);
    expect(result.clearedReports).toEqual(["expired-live"]);
    expect(result.childRows).toEqual({
      community_post_vote: 2,
      community_saved_post: 1,
      community_comment: 2,
    });
    expect(result.skipped).toEqual([]);
    expect(result.budgetDeleted).toBe(1);
    expect(state.posts.map((p) => p.id).sort()).toEqual([
      "fresh-hidden-post",
      "fresh-post",
      "live-post",
      "reported-post",
    ]);
    expect(state.comments.map((c) => c.id).sort()).toEqual([
      "live-comment",
      "reported-comment",
    ]);
    expect(state.budget).toHaveLength(2);
    expect(
      state.reports.map(({ id, status, hasText }) => ({ id, status, hasText })),
    ).toEqual([
      { id: "report-0", status: "OPEN", hasText: true },
      { id: "report-1", status: "REVIEWED", hasText: true },
      { id: "expired-live", status: "DISMISSED", hasText: false },
      { id: "stale-open", status: "OPEN", hasText: true },
    ]);
    expect(result.afterwards?.posts).toEqual([]);
    expect(result.afterwards?.comments).toEqual([]);
    expect(result.reportsAfterwards?.delete).toEqual([]);
    expect(result.reportsAfterwards?.clear).toEqual([]);

    const again = await purgeCommunity(
      store,
      { apply: true, max: 500 },
      NOW,
      silent,
    );
    expect(again.purgedPosts).toEqual([]);
    expect(again.purgedComments).toEqual([]);
    expect(again.deletedReports).toEqual([]);
    expect(again.clearedReports).toEqual([]);
    expect(again.budgetDeleted).toBe(0);
  });

  it("skips content that gains a report between the plan and the delete", async () => {
    const { store, state } = scenario();
    const purgePost = store.purgePost;
    store.purgePost = async (id, cutoff) => {
      if (id !== "old-post") {
        return purgePost(id, cutoff);
      }
      state.reports.push({
        id: "late-report",
        targetType: "COMMENT",
        targetId: "on-old-deleted",
        status: "OPEN",
        dateModified: NOW,
        hasText: true,
      });
      return purgePost(id, cutoff);
    };

    const result = await purgeCommunity(
      store,
      { apply: true, max: 500 },
      NOW,
      silent,
    );

    expect(result.purgedPosts).toEqual(["hidden-post"]);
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

/**
 * The trigger this purge, and the reconciliation after it, still do not have.
 *
 * SCRUM-675 settled how retention sweeps run: a scheduled Lambda beside the
 * report digest in `infra/`. Nobody working in this repository can deploy one,
 * so SCRUM-871 carries that work for all four sweeps, this one included. Until
 * it lands, the purge and `reconcile-community-counters.ts` are hand-run
 * chores. A hand-run chore is a process control: nothing in the repository
 * makes anybody run it.
 *
 * **This is the part that is not a process control.** No launch date is
 * recorded, so the deadline is set against the earliest launch possible: the
 * flag was still off in production when the date was chosen, on 2026-12-18.
 * Content removed that day passes the 90-day window on 2027-03-18. This trips
 * on 2027-03-01, before that, and the failure message is the handover. It is
 * one tripwire for both scripts, because they wait on one piece of missing
 * work and the reconciliation runs straight after the purge.
 *
 * The `expire-*` tripwires trip on 2027-07-01 instead. Their first rows age out
 * on 2027-10-14, and this window is shorter. The reasons for a landmine over a
 * passing warning or a calendar reminder are recorded on those tests.
 */
describe("the trigger the Community purge still does not have", () => {
  const REVIEW_DEADLINE = Date.parse("2027-03-01T00:00:00.000Z");

  const INSIDE_WINDOW =
    "no Community content can be past its window yet; nothing is overdue";

  // Flush to the left margin: leading spaces inside a template literal are
  // part of the string, and this one is read in CI output, not in the source.
  const OVERDUE = `
It is 2027-03-01 or later and scripts/purge-community-content.ts STILL HAS NO TRIGGER.
Neither has scripts/reconcile-community-counters.ts, which runs straight after it.

If Community went live in production, posts and comments removed 90 days
earlier are now past the window decided on SCRUM-748, and resolved reports
follow 12 months after resolution. Every day nobody runs the purge is a day in
which the stated retention is not true.

Three ways to resolve this, in order of preference:

  1. Finish SCRUM-871 - the scheduled Lambda that SCRUM-675 chose, for this
     purge and the reconciliation after it. This test is deleted as part of
     that work.

  2. Run both by hand, in this order, and keep running them:
       npx ts-node scripts/purge-community-content.ts                # what would go
       npx ts-node scripts/purge-community-content.ts --apply        # delete it
       npx ts-node scripts/reconcile-community-counters.ts           # drift and orphans
       npx ts-node scripts/reconcile-community-counters.ts --apply   # correct drift
     Read each script's Target: line before --apply. Record every run on
     SCRUM-871. There is deliberately no run-state table in this repository,
     so an unrecorded run is an unanswerable question.

  3. Move REVIEW_DEADLINE below - but only if deferring is a deliberate
     decision, and say why on SCRUM-871. If Community is still off in
     production, nothing has aged, and the new date is the launch date plus
     90 days minus two weeks. "This test is in the way" is not a reason.

Deleting this test without doing one of those three removes the only thing in
this repository that enforces the Community retention window at all.
`;

  /**
   * Two strings rather than a boolean, so Jest's diff prints the message above
   * in full. A bare `expected false` tells a reader in March 2027 nothing.
   */
  const schedulingStatus = (now: number): string =>
    now < REVIEW_DEADLINE ? INSIDE_WINDOW : OVERDUE;

  it("stays quiet on the last millisecond of February 2027", () => {
    expect(schedulingStatus(Date.parse("2027-02-28T23:59:59.999Z"))).toBe(
      INSIDE_WINDOW,
    );
  });

  it("trips at the start of 2027-03-01", () => {
    expect(schedulingStatus(Date.parse("2027-03-01T00:00:00.000Z"))).toBe(
      OVERDUE,
    );
  });

  /**
   * At the deadline, only content removed before 2026-12-01 could be eligible.
   * The flag was off in production until at least 2026-12-18, so the tripwire
   * fires before anything can be. If the window is shortened, this fails, and
   * the deadline needs moving earlier with it.
   */
  it("fires before any content removed since the deadline was set can age out", () => {
    const deadlineCutoff = contentCutoff(new Date(REVIEW_DEADLINE));
    expect(deadlineCutoff).toEqual(new Date("2026-12-01T00:00:00.000Z"));
    expect(deadlineCutoff.getTime()).toBeLessThan(
      Date.parse("2026-12-18T00:00:00.000Z"),
    );
  });

  it("has not reached the deadline, or the purge has a trigger by now", () => {
    expect(schedulingStatus(Date.now())).toBe(INSIDE_WINDOW);
  });
});
