/**
 * Hard-delete Community content and reports past their retention windows, and
 * clear expired rate-limit buckets (SCRUM-790, SCRUM-869, spec §9.4 and §6.2).
 *
 * **The windows are decided on SCRUM-748** (2026-12-17): 90 days for removed
 * content and 12 months for resolved reports. That ticket records the
 * reasoning and the alternatives, and `src/server/db/README.md` restates them
 * under "Community content retention". The owner is the project lead. No
 * Northeastern policy sets the numbers, because the app is student-operated
 * and its terms disclaim university responsibility for its data. Spec §17.3's
 * open question is closed.
 *
 * What it deletes:
 *
 *   - **A post removed more than the window ago**, together with every child
 *     row: all its comments (anyone's, live or not, because a comment cannot
 *     outlive its post), its votes and its saves. "Removed" means its author
 *     deleted it or a moderator or the auto-hide hid it, and the window runs
 *     from whichever came first (SCRUM-869). See {@link removedAt}.
 *   - **A comment removed more than the window ago**, on a post that is not
 *     itself being purged.
 *   - **A resolved `community_report` more than 12 months after its
 *     resolution**, `content_snapshot`, `message` and `review_note` with it —
 *     except that a report whose target still exists keeps its row, with those
 *     three columns set to null. See {@link reportAction}.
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
 *   - **Content that was hidden and then restored.** A moderator's `DISMISS`
 *     clears `hiddenAt`, so restored content is live content again.
 *   - **An open report**, however old. One last written more than twelve
 *     months ago is listed as held, since a queue that old needs a moderator.
 *   - **A report's row while its target exists.** `shouldAutoHide` reads a
 *     `DISMISSED` report on a target as a moderator's veto against hiding it
 *     again automatically, and it reads `status` alone, so a cleared row keeps
 *     the veto while the personal text goes. The row is deleted on the first
 *     run after the target is purged.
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
 *   - **A report is deleted or cleared by one guarded statement**, whose
 *     `WHERE` repeats the whole rule: resolved, past the window, and for a
 *     delete, no target. Nothing writes a resolved report, and a target never
 *     comes back once purged, so the statement cannot act on a stale plan.
 *   - **`--max` ceiling** (default 500) on the number of posts, comments and
 *     reports one run would delete or clear. Above it the whole run, budget
 *     rows included, refuses rather than deleting anything.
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
 * schedules either script yet: SCRUM-871 carries the Lambda. Until then a
 * dated tripwire in `purge-community-content.test.ts` fails from 2027-03-01,
 * before any content can age past the window.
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
 * Days a deleted or hidden post or comment is kept before it is hard-deleted.
 *
 * **Decided on SCRUM-748** (2026-12-17), one window for both kinds of
 * removal. It is spec §9.4's figure, now confirmed. It is not the carpool
 * records' 12 months, because the author asked for this content to be deleted
 * or a moderator removed it, and any report on it keeps its own snapshot as
 * evidence. A change to it is a retention-policy change and belongs on a
 * ticket, not in a drive-by edit.
 */
export const RETENTION_DAYS = 90;

/**
 * Months a resolved report is kept after its resolution.
 *
 * **Decided on SCRUM-748** (2026-12-17). The same twelve months as
 * `PAIRING_RETENTION_MONTHS` and `CONTACT_RETENTION_MONTHS`, because a report
 * serves the purpose those records serve: tracing a safety concern across a
 * co-op cycle and the term after it. A separate constant rather than an import
 * of either, for the reason `CONTACT_RETENTION_MONTHS` gives: they are
 * policies that coincide, so shortening one must not silently shorten another.
 */
export const REPORT_RETENTION_MONTHS = 12;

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

/** Content removed strictly before this instant is past the window. */
export const contentCutoff = (now: Date): Date =>
  new Date(now.getTime() - RETENTION_DAYS * DAY_MS);

/**
 * A report resolved strictly before this instant is past its window.
 *
 * Calendar months, as `contactRetentionCutoff` counts them, so a report's
 * lifetime does not depend on a leap day. In UTC rather than local time, so
 * the boundary does not move with the timezone of the operator's machine.
 */
export const reportCutoff = (now: Date): Date => {
  const cutoff = new Date(now.getTime());
  cutoff.setUTCMonth(cutoff.getUTCMonth() - REPORT_RETENTION_MONTHS);
  return cutoff;
};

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
  "not-removed" | "inside-window" | "open-report" | "recently-resolved-report";

/** When content stopped being public, as the two columns that record it say. */
export type Removal = { deletedAt: Date | null; hiddenAt: Date | null };

/**
 * When content stopped being public: the earlier of its author's delete and a
 * hide, or `null` if neither has happened.
 *
 * The earlier, not the later, because the window measures how long content
 * has been out of public view (SCRUM-748). A post hidden in March and deleted
 * by its author in May has been gone since March.
 */
export const removedAt = ({ deletedAt, hiddenAt }: Removal): Date | null => {
  if (deletedAt === null) {
    return hiddenAt;
  }
  if (hiddenAt === null) {
    return deletedAt;
  }
  return hiddenAt.getTime() < deletedAt.getTime() ? hiddenAt : deletedAt;
};

/** Which removal started the clock, for the operator. A tie reads "deleted". */
const removedHow = (removal: Removal): "deleted" | "hidden" =>
  removal.hiddenAt !== null && removedAt(removal) !== removal.deletedAt
    ? "hidden"
    : "deleted";

/**
 * Whether content may be hard-deleted, and if not, why.
 *
 * Pure, and the single statement of the rule: the plan and the locked re-check
 * inside each delete's transaction both call it.
 *
 * Content is kept while it is neither deleted nor hidden, while it was removed
 * within the window, while any report on it is open, and for the window after
 * any report on it was resolved (§9.4: "until resolution, then 90 days").
 * Restored content has no `hiddenAt`, so it is held as `not-removed`.
 * `dateModified` is the resolution time: a resolve writes it explicitly, and
 * nothing writes a resolved report afterwards. An open report is checked
 * first, because it is the stronger reason and the one an operator most needs
 * to see.
 */
export const holdReason = (
  content: Removal & { reports: readonly ReportState[] },
  cutoff: Date,
): Hold | null => {
  const removed = removedAt(content);
  if (removed === null) {
    return "not-removed";
  }
  if (content.reports.some((report) => report.status === "OPEN")) {
    return "open-report";
  }
  if (removed.getTime() >= cutoff.getTime()) {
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

/** A deleted or hidden post, with everything purging it would take. */
export type RemovedPost = Removal & {
  id: string;
  /** Reports on the post **and** on any of its comments. */
  reports: ReportState[];
  /** The rows purging it would delete from each child table. */
  children: ChildCounts;
};

/** A deleted or hidden comment. */
export type RemovedComment = Removal & {
  id: string;
  postId: string;
  /** Reports on this comment. */
  reports: ReportState[];
};

export type Held<T, R = Hold> = { item: T; reason: R };

export type ContentPlan = {
  posts: RemovedPost[];
  comments: RemovedComment[];
  heldPosts: Held<RemovedPost>[];
  heldComments: Held<RemovedComment>[];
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
  posts: readonly RemovedPost[],
  comments: readonly RemovedComment[],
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

/** A report last written before the report cutoff, as the plan sees it. */
export type AgedReport = {
  id: string;
  status: CommunityReportStatus;
  /** For a resolved report, when it was resolved. */
  dateModified: Date;
  /** Whether the post or comment `targetId` names still has a row. */
  targetExists: boolean;
  /** Whether any of `content_snapshot`, `message` and `review_note` is set. */
  hasText: boolean;
};

/** What happens to a report past its window. */
export type ReportAction = "delete" | "clear";

/** Why a report past its window is kept as it is. */
export type ReportHold = "open-report" | "inside-window";

/**
 * What the purge does with one report: delete it, clear it, keep it for a
 * reason the operator should see, or nothing at all (`null`).
 *
 * Pure, and the single statement of the rule. The guarded statements in
 * {@link PurgeStore.purgeReport} repeat it in their `WHERE`.
 *
 *   - **An open report is kept**, however old. Nothing has been decided about
 *     it, so it is evidence still in use.
 *   - **A report resolved at or after the cutoff is kept.** `dateModified` is
 *     the resolution time, for the reason {@link holdReason} gives.
 *   - **A resolved report whose target is gone is deleted.**
 *   - **A resolved report whose target still exists is cleared, not
 *     deleted.** `shouldAutoHide` reads a `DISMISSED` report as a veto, and
 *     deleting the row would let fresh reports auto-hide content a moderator
 *     has already ruled on. SCRUM-869 set the rule for `DISMISSED`, expecting a
 *     `REVIEWED` report's target to be gone by then, since it was hidden and
 *     has been purged. That holds once the purge runs on schedule, and until
 *     it does a `REVIEWED` row on content still waiting to be purged is
 *     cleared too: `hasReviewedReport` is what stops a later dismissal from
 *     restoring a deliberate hide, so it must not vanish before the content
 *     does.
 *   - **A cleared report on a live target needs nothing**, which is what makes
 *     a second run a no-op. It returns `null` rather than a hold, because it is
 *     kept by design rather than waiting on anything, and listing every one
 *     would grow without bound.
 */
export const reportAction = (
  report: AgedReport,
  cutoff: Date,
): ReportAction | ReportHold | null => {
  if (report.status === "OPEN") {
    return "open-report";
  }
  if (report.dateModified.getTime() >= cutoff.getTime()) {
    return "inside-window";
  }
  if (!report.targetExists) {
    return "delete";
  }
  return report.hasText ? "clear" : null;
};

export type ReportPlan = {
  delete: AgedReport[];
  clear: AgedReport[];
  held: Held<AgedReport, ReportHold>[];
};

/** What `--apply` would do to reports, and which it would keep and why. */
export const planReports = (
  reports: readonly AgedReport[],
  cutoff: Date,
): ReportPlan => {
  const plan: ReportPlan = { delete: [], clear: [], held: [] };
  for (const report of reports) {
    const action = reportAction(report, cutoff);
    if (action === "delete") {
      plan.delete.push(report);
    } else if (action === "clear") {
      plan.clear.push(report);
    } else if (action !== null) {
      plan.held.push({ item: report, reason: action });
    }
  }
  return plan;
};

/**
 * The outcome of one report's guarded write. `deleted` and `cleared` can each
 * differ from the plan: a report planned for clearing is deleted instead when
 * this run purged its target first.
 */
export type ReportOutcome = "deleted" | "cleared" | "unchanged";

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
  /** Every post removed before `cutoff`, with its reports and children. */
  readRemovedPosts(cutoff: Date): Promise<RemovedPost[]>;
  /** Every comment removed before `cutoff`, with its reports. */
  readRemovedComments(cutoff: Date): Promise<RemovedComment[]>;
  /** Deletes the post and its children, if still eligible under lock. */
  purgePost(id: string, cutoff: Date): Promise<PurgeOutcome>;
  /** Deletes the comment, if still eligible under lock. */
  purgeComment(id: string, cutoff: Date): Promise<PurgeOutcome>;
  /** Every report last written before `cutoff`, open or resolved. */
  readAgedReports(cutoff: Date): Promise<AgedReport[]>;
  /**
   * Deletes the report if it is resolved before `cutoff` and its target is
   * gone; otherwise clears its text if it is resolved before `cutoff` and has
   * any. Each write's `WHERE` carries its whole condition.
   */
  purgeReport(id: string, cutoff: Date): Promise<ReportOutcome>;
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

/**
 * The SQL form of `removedAt(row) < cutoff`, for the table aliased `alias`.
 *
 * The earlier of two nullable instants is before the cutoff exactly when
 * either one is, and a `NULL` column compares as unknown, so it never matches
 * by itself. `LEAST` would not do: it is `NULL` when either argument is.
 * `alias` is a constant at every call site, never input, which is what makes
 * splicing it with `Prisma.raw` safe; `null` leaves the columns unqualified,
 * for a single-table `DELETE`.
 */
const removedBefore = (alias: "p" | "c" | null, cutoff: Date): Prisma.Sql => {
  const prefix = alias === null ? "" : `${alias}.`;
  return Prisma.sql`(${Prisma.raw(`${prefix}\`deleted_at\``)} < ${cutoff}
           OR ${Prisma.raw(`${prefix}\`hidden_at\``)} < ${cutoff})`;
};

/** A `0`/`1` from MySQL, which the driver may hand back as a `bigint`. */
const isTrue = (value: bigint | number | boolean): boolean =>
  Number(value) === 1;

export const prismaPurgeStore = (prisma: PrismaClient): PurgeStore => ({
  // No index serves `deleted_at` or `hidden_at`, so each read scans its table,
  // like the reconciliation's `GROUP BY`. It is an occasional operator's read,
  // not a request path.
  readRemovedPosts: async (cutoff) => {
    const posts = await prisma.$queryRaw<
      { id: string; deleted_at: Date | null; hidden_at: Date | null }[]
    >`
      SELECT p.\`id\`, p.\`deleted_at\`, p.\`hidden_at\`
        FROM \`community_post\` AS p
       WHERE ${removedBefore("p", cutoff)}
       ORDER BY p.\`id\``;
    const counts = new Map<string, ChildCounts>();
    for (const { table } of POST_CHILDREN) {
      const rows = await prisma.$queryRaw<
        { post_id: string; n: bigint | number }[]
      >`
        SELECT c.\`post_id\`, COUNT(*) AS n
          FROM ${Prisma.raw(`\`${table}\``)} AS c
          JOIN \`community_post\` AS p ON p.\`id\` = c.\`post_id\`
         WHERE ${removedBefore("p", cutoff)}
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
         WHERE ${removedBefore("p", cutoff)}
        UNION ALL
        SELECT c.\`post_id\` AS owner_id, r.\`status\`, r.\`date_modified\`
          FROM \`community_report\` AS r
          JOIN \`community_comment\` AS c
            ON r.\`target_type\` = 'COMMENT' AND r.\`target_id\` = c.\`id\`
          JOIN \`community_post\` AS p
            ON p.\`id\` = c.\`post_id\`
         WHERE ${removedBefore("p", cutoff)}`,
    );
    return posts.map((row) => ({
      id: row.id,
      deletedAt: row.deleted_at,
      hiddenAt: row.hidden_at,
      reports: reports.get(row.id) ?? [],
      children: counts.get(row.id) ?? noChildren(),
    }));
  },

  readRemovedComments: async (cutoff) => {
    const comments = await prisma.$queryRaw<
      {
        id: string;
        post_id: string;
        deleted_at: Date | null;
        hidden_at: Date | null;
      }[]
    >`
      SELECT c.\`id\`, c.\`post_id\`, c.\`deleted_at\`, c.\`hidden_at\`
        FROM \`community_comment\` AS c
       WHERE ${removedBefore("c", cutoff)}
       ORDER BY c.\`id\``;
    const reports = groupReports(
      await prisma.$queryRaw<ReportRow[]>`
        SELECT r.\`target_id\` AS owner_id, r.\`status\`, r.\`date_modified\`
          FROM \`community_report\` AS r
          JOIN \`community_comment\` AS c
            ON r.\`target_type\` = 'COMMENT' AND r.\`target_id\` = c.\`id\`
         WHERE ${removedBefore("c", cutoff)}`,
    );
    return comments.map((row) => ({
      id: row.id,
      postId: row.post_id,
      deletedAt: row.deleted_at,
      hiddenAt: row.hidden_at,
      reports: reports.get(row.id) ?? [],
    }));
  },

  // Lock order: reports, then comments, then the post. See the module comment
  // for why that order and no other.
  purgePost: (id, cutoff) =>
    prisma.$transaction(async (tx): Promise<PurgeOutcome> => {
      // Unlocked, only to know which comments' reports to lock. The locked
      // read below must agree, or the candidate is skipped. Nothing adds a
      // comment to a deleted or hidden post — `lockPostForUpdate` refuses
      // both — so a disagreement means something this script does not expect.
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
      const posts = await tx.$queryRaw<
        { deleted_at: Date | null; hidden_at: Date | null }[]
      >`
        SELECT \`deleted_at\`, \`hidden_at\` FROM \`community_post\`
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
        {
          deletedAt: posts[0].deleted_at,
          hiddenAt: posts[0].hidden_at,
          reports,
        },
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
           AND ${removedBefore(null, cutoff)}`;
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
  // The post is not locked: neither a deleted comment nor a hidden one is in
  // `comment_count` (SCRUM-806), so removing it moves no counter.
  purgeComment: (id, cutoff) =>
    prisma.$transaction(async (tx): Promise<PurgeOutcome> => {
      const reports = await lockReports(tx, "COMMENT", [id]);
      const rows = await tx.$queryRaw<
        { deleted_at: Date | null; hidden_at: Date | null }[]
      >`
        SELECT \`deleted_at\`, \`hidden_at\` FROM \`community_comment\`
         WHERE \`id\` = ${id}
           FOR UPDATE`;
      if (rows.length === 0) {
        return { purged: false, reason: "gone" };
      }
      const reason = holdReason(
        {
          deletedAt: rows[0].deleted_at,
          hiddenAt: rows[0].hidden_at,
          reports,
        },
        cutoff,
      );
      if (reason !== null) {
        return { purged: false, reason };
      }
      const deleted = await tx.$executeRaw`
        DELETE FROM \`community_comment\`
         WHERE \`id\` = ${id}
           AND ${removedBefore(null, cutoff)}`;
      if (deleted !== 1) {
        throw new Error(
          `comment ${id}: expected to delete 1 row, deleted ${deleted}`,
        );
      }
      return { purged: true, children: noChildren() };
    }),

  // No index serves `date_modified`, so this scans the table, as the content
  // reads do. `target_id` is a plain id rather than a relation, so whether the
  // target exists is a lookup by primary key in its own table.
  readAgedReports: async (cutoff) => {
    const rows = await prisma.$queryRaw<
      {
        id: string;
        status: CommunityReportStatus;
        date_modified: Date;
        target_exists: bigint | number;
        has_text: bigint | number;
      }[]
    >`
      SELECT r.\`id\`, r.\`status\`, r.\`date_modified\`,
             CASE r.\`target_type\`
               WHEN 'POST' THEN EXISTS (
                 SELECT 1 FROM \`community_post\` AS p
                  WHERE p.\`id\` = r.\`target_id\`)
               ELSE EXISTS (
                 SELECT 1 FROM \`community_comment\` AS c
                  WHERE c.\`id\` = r.\`target_id\`)
             END AS target_exists,
             (r.\`content_snapshot\` IS NOT NULL
               OR r.\`message\` IS NOT NULL
               OR r.\`review_note\` IS NOT NULL) AS has_text
        FROM \`community_report\` AS r
       WHERE r.\`date_modified\` < ${cutoff}
       ORDER BY r.\`id\``;
    return rows.map((row) => ({
      id: row.id,
      status: row.status,
      dateModified: row.date_modified,
      targetExists: isTrue(row.target_exists),
      hasText: isTrue(row.has_text),
    }));
  },

  // Two guarded statements and no transaction, the way
  // `PrismaReportRepository.resolve` writes a report: each `WHERE` carries its
  // whole condition, and MySQL evaluates it against the row it is changing.
  // A locked read first would add nothing. No write path touches a resolved
  // report (every one of them requires `status = 'OPEN'`), a resolved report
  // never reopens, and a purged target never comes back, so the only thing
  // that can change under the plan is a target being purged, which turns a
  // clear into a delete, and the delete is tried first.
  //
  // Raw SQL bypasses `@updatedAt`, so clearing leaves `date_modified` at the
  // resolution time, which is what the next run measures from.
  purgeReport: async (id, cutoff) => {
    const deleted = await prisma.$executeRaw`
      DELETE FROM \`community_report\`
       WHERE \`id\` = ${id}
         AND \`status\` <> 'OPEN'
         AND \`date_modified\` < ${cutoff}
         AND NOT EXISTS (
           SELECT 1 FROM \`community_post\` AS p
            WHERE \`community_report\`.\`target_type\` = 'POST'
              AND p.\`id\` = \`community_report\`.\`target_id\`)
         AND NOT EXISTS (
           SELECT 1 FROM \`community_comment\` AS c
            WHERE \`community_report\`.\`target_type\` = 'COMMENT'
              AND c.\`id\` = \`community_report\`.\`target_id\`)`;
    if (deleted === 1) {
      return "deleted";
    }
    // The text predicate keeps the count honest: Prisma reports matched rows,
    // not changed ones, so without it an already-cleared row would read as a
    // second clear.
    const cleared = await prisma.$executeRaw`
      UPDATE \`community_report\`
         SET \`content_snapshot\` = NULL,
             \`message\` = NULL,
             \`review_note\` = NULL
       WHERE \`id\` = ${id}
         AND \`status\` <> 'OPEN'
         AND \`date_modified\` < ${cutoff}
         AND (\`content_snapshot\` IS NOT NULL
           OR \`message\` IS NOT NULL
           OR \`review_note\` IS NOT NULL)`;
    return cleared === 1 ? "cleared" : "unchanged";
  },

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

/** `"deleted 2026-06-01"` or `"hidden 2026-06-01"`: which removal started the clock. */
const describeRemoval = (removal: Removal): string =>
  `${removedHow(removal)} ${day(removedAt(removal) as Date)}`;

/** The content plan as the operator reads it: ids and counts, never content. */
export const formatPlan = (plan: ContentPlan): string[] => [
  ...plan.posts.map(
    (post) =>
      `  post       ${post.id}: ${describeRemoval(post)}, with ` +
      describeChildren(post.children),
  ),
  ...plan.comments.map(
    (comment) =>
      `  comment    ${comment.id}: ${describeRemoval(comment)}, ` +
      `on post ${comment.postId}`,
  ),
  ...plan.heldPosts.map(
    ({ item, reason }) => `  held post  ${item.id}: ${reason}`,
  ),
  ...plan.heldComments.map(
    ({ item, reason }) => `  held comment ${item.id}: ${reason}`,
  ),
];

/** The report plan as the operator reads it: ids and dates, never text. */
export const formatReportPlan = (plan: ReportPlan): string[] => [
  ...plan.delete.map(
    (report) =>
      `  report     ${report.id}: ${report.status} ${day(report.dateModified)}, ` +
      "target gone, delete",
  ),
  ...plan.clear.map(
    (report) =>
      `  report     ${report.id}: ${report.status} ${day(report.dateModified)}, ` +
      "target exists, clear text",
  ),
  ...plan.held.map(({ item, reason }) => `  held report ${item.id}: ${reason}`),
];

export type BudgetPlan = {
  action: CommunityBudgetAction;
  before: Date;
  rows: number;
};

export type PurgeResult = {
  cutoff: Date;
  reportCutoff: Date;
  plan: ContentPlan;
  reports: ReportPlan;
  budget: BudgetPlan[];
  /** `true` when the run stopped at the `--max` ceiling without deleting. */
  refused: boolean;
  purgedPosts: string[];
  purgedComments: string[];
  /** Rows removed with the purged posts. */
  childRows: ChildCounts;
  deletedReports: string[];
  clearedReports: string[];
  skipped: { id: string; reason: string }[];
  budgetDeleted: number;
  /**
   * The content plan recomputed after deleting. `null` on a dry run, a
   * refusal, or when there was nothing to do. Empty lists after a clean
   * `--apply`.
   */
  afterwards: ContentPlan | null;
  /** The report plan recomputed after deleting, on the same terms. */
  reportsAfterwards: ReportPlan | null;
};

const ACTIONS = Object.keys(BUDGET_RULES) as CommunityBudgetAction[];

const readContentPlan = async (
  store: PurgeStore,
  cutoff: Date,
): Promise<ContentPlan> =>
  planContent(
    await store.readRemovedPosts(cutoff),
    await store.readRemovedComments(cutoff),
    cutoff,
  );

/**
 * One run: plan, report, and on `--apply` delete and plan again.
 *
 * Content goes before reports, so a report whose target this run purges is
 * deleted in the same run rather than cleared and deleted by the next one.
 * Nothing a report step does can change a content decision: content is held
 * only by open reports and by reports resolved inside the 90-day window, and
 * the report step touches neither.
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
  const reportsBefore = reportCutoff(now);
  const plan = await readContentPlan(store, cutoff);
  const reports = planReports(
    await store.readAgedReports(reportsBefore),
    reportsBefore,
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
  const reportCount = reports.delete.length + reports.clear.length;

  const result: PurgeResult = {
    cutoff,
    reportCutoff: reportsBefore,
    plan,
    reports,
    budget,
    refused: false,
    purgedPosts: [],
    purgedComments: [],
    childRows: noChildren(),
    deletedReports: [],
    clearedReports: [],
    skipped: [],
    budgetDeleted: 0,
    afterwards: null,
    reportsAfterwards: null,
  };

  log(
    `Retention windows (decided on SCRUM-748): content ${RETENTION_DAYS} days, ` +
      `reports ${REPORT_RETENTION_MONTHS} months. Content deleted or hidden ` +
      `before ${cutoff.toISOString()} is past it; reports resolved before ` +
      `${reportsBefore.toISOString()} are past theirs.`,
  );
  log(
    `${plan.posts.length} post(s) and ${plan.comments.length} comment(s) to ` +
      `delete; ${plan.heldPosts.length} post(s) and ` +
      `${plan.heldComments.length} comment(s) held. ` +
      `${reports.delete.length} report(s) to delete and ` +
      `${reports.clear.length} to clear; ${reports.held.length} held. ` +
      `${budgetRows} expired budget row(s).`,
  );
  for (const line of [...formatPlan(plan), ...formatReportPlan(reports)]) {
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

  if (contentCount === 0 && reportCount === 0 && budgetRows === 0) {
    log(
      "\nNothing to do: no content or report is past its window and no " +
        "budget row has expired.",
    );
    return result;
  }

  if (contentCount + reportCount > options.max) {
    log(
      `\nRefusing to run: ${contentCount} posts and comments and ` +
        `${reportCount} reports are eligible, more than --max ${options.max}. ` +
        "Check the plan, then re-run with a higher --max.",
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
  for (const report of [...reports.delete, ...reports.clear]) {
    const outcome = await store.purgeReport(report.id, reportsBefore);
    if (outcome === "deleted") {
      result.deletedReports.push(report.id);
    } else if (outcome === "cleared") {
      result.clearedReports.push(report.id);
    } else {
      result.skipped.push({ id: report.id, reason: "unchanged" });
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
      `${result.deletedReports.length} report(s), and cleared the text of ` +
      `${result.clearedReports.length}; ` +
      `${result.budgetDeleted} budget row(s).`,
  );
  for (const skip of result.skipped) {
    log(`  skipped    ${skip.id}: ${skip.reason}`);
  }
  log(
    "\nNow run scripts/reconcile-community-counters.ts, which sweeps for " +
      "orphans (spec §9.3).",
  );

  result.afterwards = await readContentPlan(store, cutoff);
  result.reportsAfterwards = planReports(
    await store.readAgedReports(reportsBefore),
    reportsBefore,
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
    const content = result.afterwards;
    const reports = result.reportsAfterwards;
    const remaining =
      (content ? content.posts.length + content.comments.length : 0) +
      (reports ? reports.delete.length + reports.clear.length : 0);
    if (remaining > 0) {
      console.error(
        "\nWork past a window remains after deleting:\n" +
          [
            ...(content
              ? formatPlan({ ...content, heldPosts: [], heldComments: [] })
              : []),
            ...(reports ? formatReportPlan({ ...reports, held: [] }) : []),
          ].join("\n") +
          "\nRe-run the dry run to see why before running --apply again.",
      );
      return 1;
    }
    if (content) {
      console.log("Verified: nothing past a window remains to delete.");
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
