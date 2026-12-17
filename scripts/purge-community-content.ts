/**
 * Hard-delete Community content past its retention window, and clear expired
 * rate-limit buckets (SCRUM-790, spec §9.4 and §6.2).
 *
 * **The window is decided: 90 days, on SCRUM-748** (2026-12-17), which is
 * where the reasoning and the alternatives are recorded, and restated in
 * `src/server/db/README.md` under "Community content retention". The owner is
 * the project lead. No Northeastern policy sets the number, because the
 * app is student-operated and its terms disclaim university responsibility for
 * its data. Spec §17.3's open question is closed.
 *
 * SCRUM-748 also decided two windows this script does not enforce yet: 90
 * days for hidden content and 12 months for resolved reports. SCRUM-869
 * extends the script to them.
 *
 * What it deletes:
 *
 *   - **A post its author deleted more than the window ago**, together with
 *     every child row: all its comments (anyone's, live or not, because a
 *     comment cannot outlive its post), its votes and its saves.
 *   - **A comment its author deleted more than the window ago**, on a post that
 *     is not itself being purged.
 *   - **`community_action_budget` rows whose window ended more than a day
 *     ago.** Each action's window length comes from `BUDGET_RULES`, so a
 *     day-long bucket is not mistaken for an hour-long one and cleared while it
 *     is still counting. An expired bucket can never be claimed again: every
 *     claim addresses the bucket `now` falls in.
 *
 * What it never deletes:
 *
 *   - **Content under an open report, or under a report resolved within the
 *     window** — "until resolution, then 90 days" (§9.4). For a post, that
 *     includes a report on any of its comments, since purging the post takes
 *     the comments with it. See {@link holdReason}.
 *   - **Hidden content that is not deleted, yet.** `hiddenAt` is a moderator's
 *     or the auto-hide's act, not the author's. SCRUM-748 gave it the same 90
 *     days, measured from the hide. SCRUM-869 is the work to enforce that.
 *   - **`community_report`, and so `content_snapshot`, yet.** A report
 *     outlives the target it describes by design: `target_id` is a plain id,
 *     not a relation. SCRUM-748 decided 12 months from resolution, and SCRUM-869
 *     enforces it.
 *
 * How the delete stays safe (§6.2.3: the purge is the only hard-delete path):
 *
 *   - **One transaction per post or comment, children before parent**, so no
 *     window exists in which a parent is gone and its children are not, and a
 *     run that stops part-way leaves every candidate either whole or gone.
 *   - **It takes the write paths' locks, in their order.** A moderator's review
 *     and a report's auto-hide lock the target's report rows first, then the
 *     content (`ReportRepository.lockTarget`). An author's comment delete locks
 *     the comment, then the post. A vote locks the post, then the vote. So the
 *     purge locks the report rows, then the comments, then the post, and only
 *     then deletes. Taking them in any other order would let a review or a
 *     comment delete deadlock against it.
 *   - **Eligibility is decided again under those locks**, by the same
 *     {@link holdReason} the plan used, from rows read with `FOR UPDATE`, which
 *     is a current read rather than the transaction's REPEATABLE READ snapshot.
 *     A report filed or reopened after the dry run printed holds the content
 *     back, and the candidate is skipped rather than deleted.
 *   - **The final `DELETE` repeats the age predicate in its `WHERE`**, and the
 *     transaction rolls back unless it removed exactly one row.
 *
 * Safety, because this deletes from shared databases irreversibly:
 *
 *   - **Dry run by default.** Nothing is written without `--apply`.
 *   - **It refuses a target it cannot identify**, by the rule
 *     `provision-community-categories.ts` uses, and prints the identified
 *     target before anything else. The connection string never prints.
 *   - **`--max` ceiling** (default 500) on the number of posts and comments one
 *     run would delete. Above it the whole run, budget rows included, refuses
 *     rather than deleting anything.
 *   - **It prints ids and counts only**, never content.
 *   - **Re-running it is a no-op.** After deleting, it plans again and exits
 *     non-zero if anything eligible remains.
 *
 * Usage:
 *   npx ts-node scripts/purge-community-content.ts            # report only
 *   npx ts-node scripts/purge-community-content.ts --apply    # delete
 *   npx ts-node scripts/purge-community-content.ts --apply --max 2000
 *
 * **Run `reconcile-community-counters.ts` afterwards** (§9.3). Nothing
 * schedules either script yet.
 */

import {
  Prisma,
  PrismaClient,
  type CommunityBudgetAction,
  type CommunityReportStatus,
} from "@prisma/client";
import { BUDGET_RULES, DAY_MS } from "../src/server/community/budget/policy";
import { createParseArgs, type Options } from "./lib/parseArgs";
import {
  describeUnidentifiedTarget,
  identifyTarget,
} from "./provision-community-categories";

export type { Options };

/**
 * Days a soft-deleted post or comment is kept before it is hard-deleted.
 *
 * **Decided on SCRUM-748** (2026-12-17). It is spec §9.4's figure, now
 * confirmed. It is not the carpool records' 12 months, because the author
 * asked for this content to be deleted, and any report on it keeps its own
 * snapshot as evidence. A change to it is a retention-policy change and
 * belongs on a ticket, not in a drive-by edit.
 */
export const RETENTION_DAYS = 90;

/** How long after its window ends a budget row is kept (SCRUM-790). */
export const BUDGET_GRACE_MS = DAY_MS;

/** The `--max` default: the most posts and comments one `--apply` deletes. */
export const DEFAULT_MAX = 500;

/** Budget rows deleted per statement, so no one statement holds many locks. */
export const BUDGET_BATCH = 500;

export const parseArgs = createParseArgs(DEFAULT_MAX);

/**
 * Every table holding a post's children, each keyed by `post_id`, in the order
 * a purge deletes them. All of them go before the post itself.
 *
 * The unit suite reads the generated client's datamodel and fails if a
 * relation to `CommunityPost` is missing from this list, or if any relation to
 * `CommunityComment` appears at all, since {@link PurgeStore.purgeComment}
 * deletes a comment with no children. Each name is a constant, never input,
 * which is what makes splicing it into the SQL with `Prisma.raw` safe.
 */
export const POST_CHILDREN = [
  { table: "community_post_vote", label: "vote(s)" },
  { table: "community_saved_post", label: "save(s)" },
  { table: "community_comment", label: "comment(s)" },
] as const;

export type PostChildTable = (typeof POST_CHILDREN)[number]["table"];

/** A row count for each of a post's child tables. */
export type ChildCounts = Record<PostChildTable, number>;

export const noChildren = (): ChildCounts => ({
  community_post_vote: 0,
  community_saved_post: 0,
  community_comment: 0,
});

/** Content soft-deleted strictly before this instant is past the window. */
export const contentCutoff = (now: Date): Date =>
  new Date(now.getTime() - RETENTION_DAYS * DAY_MS);

/**
 * A budget row for `action` whose `window_start` is strictly before this
 * instant has a window that ended more than {@link BUDGET_GRACE_MS} ago.
 */
export const budgetCutoff = (action: CommunityBudgetAction, now: Date): Date =>
  new Date(now.getTime() - BUDGET_RULES[action].windowMs - BUDGET_GRACE_MS);

/** One report on a target: whether it is open, and when it last changed. */
export type ReportState = {
  status: CommunityReportStatus;
  /** For a resolved report, when it was resolved. */
  dateModified: Date;
};

/** Why a candidate is kept. `null` from {@link holdReason} means delete it. */
export type Hold =
  "not-deleted" | "inside-window" | "open-report" | "recently-resolved-report";

/**
 * Whether content may be hard-deleted, and if not, why.
 *
 * Pure, and the single statement of the rule: the plan and the locked re-check
 * inside each delete's transaction both call it.
 *
 * Content is kept while it is not soft-deleted, while it was deleted within
 * the window, while any report on it is open, and for the window after any
 * report on it was resolved (§9.4: "until resolution, then 90 days").
 * `dateModified` is the resolution time: a resolve writes it explicitly, and
 * nothing writes a resolved report afterwards. An open report is checked
 * first, because it is the stronger reason and the one an operator most needs
 * to see.
 */
export const holdReason = (
  content: { deletedAt: Date | null; reports: readonly ReportState[] },
  cutoff: Date,
): Hold | null => {
  if (content.deletedAt === null) {
    return "not-deleted";
  }
  if (content.reports.some((report) => report.status === "OPEN")) {
    return "open-report";
  }
  if (content.deletedAt.getTime() >= cutoff.getTime()) {
    return "inside-window";
  }
  if (
    content.reports.some(
      (report) => report.dateModified.getTime() >= cutoff.getTime(),
    )
  ) {
    return "recently-resolved-report";
  }
  return null;
};

/** A soft-deleted post, with everything purging it would take. */
export type DeletedPost = {
  id: string;
  deletedAt: Date;
  /** Reports on the post **and** on any of its comments. */
  reports: ReportState[];
  /** The rows purging it would delete from each child table. */
  children: ChildCounts;
};

/** A soft-deleted comment. */
export type DeletedComment = {
  id: string;
  postId: string;
  deletedAt: Date;
  /** Reports on this comment. */
  reports: ReportState[];
};

export type Held<T> = { item: T; reason: Hold };

export type ContentPlan = {
  posts: DeletedPost[];
  comments: DeletedComment[];
  heldPosts: Held<DeletedPost>[];
  heldComments: Held<DeletedComment>[];
};

/**
 * What `--apply` would delete, and what it would keep and why.
 *
 * Pure. A comment on a post that is itself being purged is left out of the
 * comment list, because the post's transaction deletes it. One on a post that
 * is held stays in: it is judged on its own reports, since purging it alone
 * does not touch the post.
 */
export const planContent = (
  posts: readonly DeletedPost[],
  comments: readonly DeletedComment[],
  cutoff: Date,
): ContentPlan => {
  const plan: ContentPlan = {
    posts: [],
    comments: [],
    heldPosts: [],
    heldComments: [],
  };
  for (const post of posts) {
    const reason = holdReason(post, cutoff);
    if (reason === null) {
      plan.posts.push(post);
    } else {
      plan.heldPosts.push({ item: post, reason });
    }
  }
  const purgedPosts = new Set(plan.posts.map((post) => post.id));
  for (const comment of comments) {
    if (purgedPosts.has(comment.postId)) {
      continue;
    }
    const reason = holdReason(comment, cutoff);
    if (reason === null) {
      plan.comments.push(comment);
    } else {
      plan.heldComments.push({ item: comment, reason });
    }
  }
  return plan;
};

/** The outcome of one locked delete. */
export type PurgeOutcome =
  | {
      purged: true;
      /** Child rows deleted with a post; all zero for a comment. */
      children: ChildCounts;
    }
  | {
      purged: false;
      /**
       * `gone` when the row is no longer there; `children-changed` when a
       * post's comments moved between the unlocked read and the locked one;
       * otherwise the {@link Hold} the locked re-check found.
       */
      reason: Hold | "gone" | "children-changed";
    };

/**
 * The operations the script needs from a database, and no more.
 *
 * A port rather than a `PrismaClient`, so the unit suite can drive the whole
 * run against an in-memory store.
 */
export interface PurgeStore {
  /** Every post soft-deleted before `cutoff`, with its reports and children. */
  readDeletedPosts(cutoff: Date): Promise<DeletedPost[]>;
  /** Every comment soft-deleted before `cutoff`, with its reports. */
  readDeletedComments(cutoff: Date): Promise<DeletedComment[]>;
  /** Deletes the post and its children, if still eligible under lock. */
  purgePost(id: string, cutoff: Date): Promise<PurgeOutcome>;
  /** Deletes the comment, if still eligible under lock. */
  purgeComment(id: string, cutoff: Date): Promise<PurgeOutcome>;
  /** Budget rows for `action` whose window starts before `before`. */
  countExpiredBudget(
    action: CommunityBudgetAction,
    before: Date,
  ): Promise<number>;
  /** Deletes at most `limit` such rows; resolves to how many it deleted. */
  deleteExpiredBudget(
    action: CommunityBudgetAction,
    before: Date,
    limit: number,
  ): Promise<number>;
}

const toNumber = (value: bigint | number): number => Number(value);

type ReportRow = {
  owner_id: string;
  status: CommunityReportStatus;
  date_modified: Date;
};

const groupReports = (rows: readonly ReportRow[]) => {
  const byOwner = new Map<string, ReportState[]>();
  for (const row of rows) {
    const list = byOwner.get(row.owner_id) ?? [];
    list.push({ status: row.status, dateModified: row.date_modified });
    byOwner.set(row.owner_id, list);
  }
  return byOwner;
};

type Tx = Prisma.TransactionClient;

/**
 * Locks every report on the given targets and reads their state.
 *
 * The statement `ReportRepository.lockTarget` issues, reading the columns
 * {@link holdReason} needs. Served by `@@index([targetType, targetId])`, so
 * under REPEATABLE READ it takes next-key locks on each target's range: a
 * report filed on one of them now waits for this transaction to commit, and a
 * review already holding one makes this transaction wait for it.
 */
const lockReports = async (
  tx: Tx,
  targetType: "POST" | "COMMENT",
  targetIds: readonly string[],
): Promise<ReportState[]> => {
  if (targetIds.length === 0) {
    return [];
  }
  const rows = await tx.$queryRaw<
    { status: CommunityReportStatus; date_modified: Date }[]
  >`
    SELECT \`status\`, \`date_modified\`
      FROM \`community_report\`
     WHERE \`target_type\` = ${targetType}
       AND \`target_id\` IN (${Prisma.join([...targetIds])})
       FOR UPDATE`;
  return rows.map((row) => ({
    status: row.status,
    dateModified: row.date_modified,
  }));
};

const sameIds = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join() === [...b].sort().join();

export const prismaPurgeStore = (prisma: PrismaClient): PurgeStore => ({
  // No index serves `deleted_at`, so each read scans its table, like the
  // reconciliation's `GROUP BY`. It is an occasional operator's read, not a
  // request path.
  readDeletedPosts: async (cutoff) => {
    const posts = await prisma.$queryRaw<{ id: string; deleted_at: Date }[]>`
      SELECT \`id\`, \`deleted_at\`
        FROM \`community_post\`
       WHERE \`deleted_at\` IS NOT NULL
         AND \`deleted_at\` < ${cutoff}
       ORDER BY \`id\``;
    const counts = new Map<string, ChildCounts>();
    for (const { table } of POST_CHILDREN) {
      const rows = await prisma.$queryRaw<
        { post_id: string; n: bigint | number }[]
      >`
        SELECT c.\`post_id\`, COUNT(*) AS n
          FROM ${Prisma.raw(`\`${table}\``)} AS c
          JOIN \`community_post\` AS p ON p.\`id\` = c.\`post_id\`
         WHERE p.\`deleted_at\` IS NOT NULL
           AND p.\`deleted_at\` < ${cutoff}
         GROUP BY c.\`post_id\``;
      for (const row of rows) {
        const entry = counts.get(row.post_id) ?? noChildren();
        entry[table] = toNumber(row.n);
        counts.set(row.post_id, entry);
      }
    }
    const reports = groupReports(
      await prisma.$queryRaw<ReportRow[]>`
        SELECT r.\`target_id\` AS owner_id, r.\`status\`, r.\`date_modified\`
          FROM \`community_report\` AS r
          JOIN \`community_post\` AS p
            ON r.\`target_type\` = 'POST' AND r.\`target_id\` = p.\`id\`
         WHERE p.\`deleted_at\` IS NOT NULL
           AND p.\`deleted_at\` < ${cutoff}
        UNION ALL
        SELECT c.\`post_id\` AS owner_id, r.\`status\`, r.\`date_modified\`
          FROM \`community_report\` AS r
          JOIN \`community_comment\` AS c
            ON r.\`target_type\` = 'COMMENT' AND r.\`target_id\` = c.\`id\`
          JOIN \`community_post\` AS p
            ON p.\`id\` = c.\`post_id\`
         WHERE p.\`deleted_at\` IS NOT NULL
           AND p.\`deleted_at\` < ${cutoff}`,
    );
    return posts.map((row) => ({
      id: row.id,
      deletedAt: row.deleted_at,
      reports: reports.get(row.id) ?? [],
      children: counts.get(row.id) ?? noChildren(),
    }));
  },

  readDeletedComments: async (cutoff) => {
    const comments = await prisma.$queryRaw<
      { id: string; post_id: string; deleted_at: Date }[]
    >`
      SELECT \`id\`, \`post_id\`, \`deleted_at\`
        FROM \`community_comment\`
       WHERE \`deleted_at\` IS NOT NULL
         AND \`deleted_at\` < ${cutoff}
       ORDER BY \`id\``;
    const reports = groupReports(
      await prisma.$queryRaw<ReportRow[]>`
        SELECT r.\`target_id\` AS owner_id, r.\`status\`, r.\`date_modified\`
          FROM \`community_report\` AS r
          JOIN \`community_comment\` AS c
            ON r.\`target_type\` = 'COMMENT' AND r.\`target_id\` = c.\`id\`
         WHERE c.\`deleted_at\` IS NOT NULL
           AND c.\`deleted_at\` < ${cutoff}`,
    );
    return comments.map((row) => ({
      id: row.id,
      postId: row.post_id,
      deletedAt: row.deleted_at,
      reports: reports.get(row.id) ?? [],
    }));
  },

  // Lock order: reports, then comments, then the post. See the module comment
  // for why that order and no other.
  purgePost: (id, cutoff) =>
    prisma.$transaction(async (tx): Promise<PurgeOutcome> => {
      // Unlocked, only to know which comments' reports to lock. The locked
      // read below must agree, or the candidate is skipped. Nothing adds a
      // comment to a deleted post — `lockPostForUpdate` refuses one — so a
      // disagreement means something this script does not expect.
      const unlocked = await tx.$queryRaw<{ id: string }[]>`
        SELECT \`id\` FROM \`community_comment\` WHERE \`post_id\` = ${id}`;
      const commentIds = unlocked.map((row) => row.id);

      const reports = [
        ...(await lockReports(tx, "POST", [id])),
        ...(await lockReports(tx, "COMMENT", commentIds)),
      ];

      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT \`id\` FROM \`community_comment\`
         WHERE \`post_id\` = ${id}
           FOR UPDATE`;
      const posts = await tx.$queryRaw<{ deleted_at: Date | null }[]>`
        SELECT \`deleted_at\` FROM \`community_post\`
         WHERE \`id\` = ${id}
           FOR UPDATE`;
      if (posts.length === 0) {
        return { purged: false, reason: "gone" };
      }
      if (
        !sameIds(
          commentIds,
          locked.map((row) => row.id),
        )
      ) {
        return { purged: false, reason: "children-changed" };
      }
      const reason = holdReason(
        { deletedAt: posts[0].deleted_at, reports },
        cutoff,
      );
      if (reason !== null) {
        return { purged: false, reason };
      }

      const children = noChildren();
      for (const { table } of POST_CHILDREN) {
        children[table] = await tx.$executeRaw`
          DELETE FROM ${Prisma.raw(`\`${table}\``)} WHERE \`post_id\` = ${id}`;
      }
      const post = await tx.$executeRaw`
        DELETE FROM \`community_post\`
         WHERE \`id\` = ${id}
           AND \`deleted_at\` IS NOT NULL
           AND \`deleted_at\` < ${cutoff}`;
      if (post !== 1) {
        // Unreachable while the row is locked and was just judged eligible;
        // throwing rolls the children back rather than orphan-proofing by
        // hope.
        throw new Error(
          `post ${id}: expected to delete 1 row, deleted ${post}`,
        );
      }
      return { purged: true, children };
    }),

  // Lock order: the comment's reports, then the comment — a review's order.
  // The post is not locked: a deleted comment is not in `comment_count`, so
  // removing it moves no counter.
  purgeComment: (id, cutoff) =>
    prisma.$transaction(async (tx): Promise<PurgeOutcome> => {
      const reports = await lockReports(tx, "COMMENT", [id]);
      const rows = await tx.$queryRaw<{ deleted_at: Date | null }[]>`
        SELECT \`deleted_at\` FROM \`community_comment\`
         WHERE \`id\` = ${id}
           FOR UPDATE`;
      if (rows.length === 0) {
        return { purged: false, reason: "gone" };
      }
      const reason = holdReason(
        { deletedAt: rows[0].deleted_at, reports },
        cutoff,
      );
      if (reason !== null) {
        return { purged: false, reason };
      }
      const deleted = await tx.$executeRaw`
        DELETE FROM \`community_comment\`
         WHERE \`id\` = ${id}
           AND \`deleted_at\` IS NOT NULL
           AND \`deleted_at\` < ${cutoff}`;
      if (deleted !== 1) {
        throw new Error(
          `comment ${id}: expected to delete 1 row, deleted ${deleted}`,
        );
      }
      return { purged: true, children: noChildren() };
    }),

  countExpiredBudget: async (action, before) => {
    const rows = await prisma.$queryRaw<{ n: bigint | number }[]>`
      SELECT COUNT(*) AS n
        FROM \`community_action_budget\`
       WHERE \`action\` = ${action}
         AND \`window_start\` < ${before}`;
    return toNumber(rows[0]?.n ?? 0);
  },

  // Keys first, then a delete by primary key. A `DELETE ... WHERE action = ?
  // AND window_start < ?` cannot use the primary key, which leads with
  // `user_id`, so under REPEATABLE READ it would lock every row it scanned —
  // the live buckets included — and stall every rate-limited action in the app
  // until it finished. Deleting by key locks only the rows it removes. The age
  // predicate rides on the delete too, so a key can never take a live bucket.
  deleteExpiredBudget: async (action, before, limit) => {
    const keys = await prisma.$queryRaw<
      { user_id: string; window_start: Date }[]
    >`
      SELECT \`user_id\`, \`window_start\`
        FROM \`community_action_budget\`
       WHERE \`action\` = ${action}
         AND \`window_start\` < ${before}
       LIMIT ${limit}`;
    if (keys.length === 0) {
      return 0;
    }
    const tuples = keys.map(
      (key) => Prisma.sql`(${key.user_id}, ${action}, ${key.window_start})`,
    );
    return prisma.$executeRaw`
      DELETE FROM \`community_action_budget\`
       WHERE (\`user_id\`, \`action\`, \`window_start\`) IN (${Prisma.join(tuples)})
         AND \`window_start\` < ${before}`;
  },
});

const day = (date: Date): string => date.toISOString().slice(0, 10);

/** `"2 vote(s), 0 save(s), 1 comment(s)"`, in {@link POST_CHILDREN} order. */
export const describeChildren = (children: ChildCounts): string =>
  POST_CHILDREN.map(({ table, label }) => `${children[table]} ${label}`).join(
    ", ",
  );

/** The plan as the operator reads it: ids and counts, never content. */
export const formatPlan = (plan: ContentPlan): string[] => [
  ...plan.posts.map(
    (post) =>
      `  post       ${post.id}: deleted ${day(post.deletedAt)}, with ` +
      describeChildren(post.children),
  ),
  ...plan.comments.map(
    (comment) =>
      `  comment    ${comment.id}: deleted ${day(comment.deletedAt)}, ` +
      `on post ${comment.postId}`,
  ),
  ...plan.heldPosts.map(
    ({ item, reason }) => `  held post  ${item.id}: ${reason}`,
  ),
  ...plan.heldComments.map(
    ({ item, reason }) => `  held comment ${item.id}: ${reason}`,
  ),
];

export type BudgetPlan = {
  action: CommunityBudgetAction;
  before: Date;
  rows: number;
};

export type PurgeResult = {
  cutoff: Date;
  plan: ContentPlan;
  budget: BudgetPlan[];
  /** `true` when the run stopped at the `--max` ceiling without deleting. */
  refused: boolean;
  purgedPosts: string[];
  purgedComments: string[];
  /** Rows removed with the purged posts. */
  childRows: ChildCounts;
  skipped: { id: string; reason: string }[];
  budgetDeleted: number;
  /**
   * The plan recomputed after deleting. `null` on a dry run, a refusal, or
   * when there was nothing to delete. Empty lists after a clean `--apply`.
   */
  afterwards: ContentPlan | null;
};

const ACTIONS = Object.keys(BUDGET_RULES) as CommunityBudgetAction[];

/**
 * One run: plan, report, and on `--apply` delete and plan again.
 *
 * `now` is a parameter so the unit suite can place content on either side of
 * the window without a clock.
 */
export const purgeCommunity = async (
  store: PurgeStore,
  options: Options,
  now: Date,
  log: (line: string) => void = console.log,
): Promise<PurgeResult> => {
  const cutoff = contentCutoff(now);
  const plan = planContent(
    await store.readDeletedPosts(cutoff),
    await store.readDeletedComments(cutoff),
    cutoff,
  );
  const budget: BudgetPlan[] = [];
  for (const action of ACTIONS) {
    const before = budgetCutoff(action, now);
    budget.push({
      action,
      before,
      rows: await store.countExpiredBudget(action, before),
    });
  }
  const budgetRows = budget.reduce((total, entry) => total + entry.rows, 0);
  const contentCount = plan.posts.length + plan.comments.length;

  const result: PurgeResult = {
    cutoff,
    plan,
    budget,
    refused: false,
    purgedPosts: [],
    purgedComments: [],
    childRows: noChildren(),
    skipped: [],
    budgetDeleted: 0,
    afterwards: null,
  };

  log(
    `Retention window: ${RETENTION_DAYS} days (decided on SCRUM-748). ` +
      `Content deleted before ${cutoff.toISOString()} is past it.`,
  );
  log(
    `${plan.posts.length} post(s) and ${plan.comments.length} comment(s) to ` +
      `delete; ${plan.heldPosts.length} post(s) and ` +
      `${plan.heldComments.length} comment(s) held. ` +
      `${budgetRows} expired budget row(s).`,
  );
  for (const line of formatPlan(plan)) {
    log(line);
  }
  for (const entry of budget) {
    if (entry.rows > 0) {
      log(
        `  budget     ${entry.action}: ${entry.rows} row(s) with a window ` +
          `starting before ${entry.before.toISOString()}`,
      );
    }
  }

  if (contentCount === 0 && budgetRows === 0) {
    log(
      "\nNothing to do: no content is past the window and no budget row has expired.",
    );
    return result;
  }

  if (contentCount > options.max) {
    log(
      `\nRefusing to run: ${contentCount} posts and comments are eligible, ` +
        `more than --max ${options.max}. Check the plan, then re-run with a ` +
        `higher --max.`,
    );
    result.refused = true;
    return result;
  }

  if (!options.apply) {
    log("\nDry run: nothing deleted. Re-run with --apply to delete.");
    return result;
  }

  for (const post of plan.posts) {
    const outcome = await store.purgePost(post.id, cutoff);
    if (outcome.purged) {
      result.purgedPosts.push(post.id);
      for (const { table } of POST_CHILDREN) {
        result.childRows[table] += outcome.children[table];
      }
    } else {
      result.skipped.push({ id: post.id, reason: outcome.reason });
    }
  }
  for (const comment of plan.comments) {
    const outcome = await store.purgeComment(comment.id, cutoff);
    if (outcome.purged) {
      result.purgedComments.push(comment.id);
    } else {
      result.skipped.push({ id: comment.id, reason: outcome.reason });
    }
  }
  for (const entry of budget) {
    if (entry.rows === 0) {
      continue;
    }
    for (;;) {
      const deleted = await store.deleteExpiredBudget(
        entry.action,
        entry.before,
        BUDGET_BATCH,
      );
      result.budgetDeleted += deleted;
      if (deleted < BUDGET_BATCH) {
        break;
      }
    }
  }

  log(
    `\nDeleted ${result.purgedPosts.length} post(s) with ` +
      `${describeChildren(result.childRows)}; ` +
      `${result.purgedComments.length} comment(s) on their own; ` +
      `${result.budgetDeleted} budget row(s).`,
  );
  for (const skip of result.skipped) {
    log(`  skipped    ${skip.id}: ${skip.reason}`);
  }
  log(
    "\nNow run scripts/reconcile-community-counters.ts, which sweeps for " +
      "orphans (spec §9.3).",
  );

  result.afterwards = planContent(
    await store.readDeletedPosts(cutoff),
    await store.readDeletedComments(cutoff),
    cutoff,
  );
  return result;
};

const main = async (): Promise<number> => {
  const options = parseArgs(process.argv.slice(2));

  // Constructed before the URL is read, because the constructor is what loads
  // `.env` into `process.env`, so the URL checked is the one used. Nothing
  // connects until the first query.
  const prisma = new PrismaClient();
  try {
    const target = identifyTarget(process.env.DATABASE_URL);
    if (!target.identified) {
      console.error(describeUnidentifiedTarget(target));
      return 1;
    }

    console.log(
      `Target:  ${target.kind} (${target.hostname}), database ${JSON.stringify(target.database)}` +
        (target.kind === "planetscale"
          ? "\n         The URL cannot say which branch. Confirm it is the one you intend."
          : ""),
    );
    console.log(
      `Mode:    ${options.apply ? "APPLY, deleting" : "dry run"} (--max ${options.max})\n`,
    );

    const result = await purgeCommunity(
      prismaPurgeStore(prisma),
      options,
      new Date(),
    );

    if (result.refused) {
      return 2;
    }
    const remaining = result.afterwards
      ? result.afterwards.posts.length + result.afterwards.comments.length
      : 0;
    if (remaining > 0 && result.afterwards) {
      console.error(
        "\nContent past the window remains after deleting:\n" +
          formatPlan({
            ...result.afterwards,
            heldPosts: [],
            heldComments: [],
          }).join("\n") +
          "\nRe-run the dry run to see why before running --apply again.",
      );
      return 1;
    }
    if (result.afterwards) {
      console.log("Verified: nothing past the window remains to delete.");
    }
    return 0;
  } finally {
    await prisma.$disconnect();
  }
};

// Only runs as a script. Importing it for the tests touches no database.
if (require.main === module) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
