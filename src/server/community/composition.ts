import { BudgetService } from "./budget/service";
import {
  PrismaBudgetRepository,
  type BudgetStore,
} from "./budget/prismaBudgetRepository";
import { ModeratorThreadService } from "./content/moderatorThread";
import { CommentService, PostService } from "./content/service";
import {
  PrismaCategoryRepository,
  PrismaCommentRepository,
  PrismaCommentVisibility,
  PrismaPostRepository,
  PrismaPostVisibility,
  type CategoryStore,
  type CommentStore,
  type PostStore,
} from "./content/prismaContentRepositories";
import { SavedPostService, VoteService } from "./engagement/service";
import {
  PrismaVoteRepository,
  type VoteStore,
} from "./engagement/prismaVoteRepository";
import {
  PrismaSavedPostRepository,
  type SavedPostStore,
} from "./engagement/prismaSavedPostRepository";
import { ContentTargetVisibility, ContentTargets } from "./content/targets";
import type { CommunityHostPort } from "./host/CommunityHostPort";
import { ProfileService, asProfileReader } from "./identity/service";
import {
  PrismaProfileRepository,
  PrismaProfileSuspensions,
  type ProfileStore,
} from "./identity/prismaProfileRepository";
import {
  PrismaReportRepository,
  type ReportStore,
} from "./moderation/prismaReportRepository";
import type { ReviewScope, ReviewTransactions } from "./moderation/ports";
import { ModerationService, ReportService } from "./moderation/service";

/**
 * The composition root.
 *
 * **The only place concrete repositories meet services.** Everything else in
 * the module names interfaces, which is what lets the whole business layer be
 * exercised against fakes. Wiring lives here so there is one file to read to
 * know what depends on what.
 */

/**
 * The client one moderator review runs over, inside its transaction.
 *
 * `ReportStore` already holds everything the review's own writes need — the
 * report delegates and `$executeRaw`, which is all `PrismaPostVisibility`,
 * `PrismaCommentVisibility` and `PrismaProfileSuspensions` ask for — and, like
 * every transaction client, no `$transaction`.
 */
export type ReviewTxStore = ReportStore;

/** The `$transaction` a review opens; see {@link prismaReviewTransactions}. */
export type ReviewStore = {
  $transaction<T>(run: (tx: ReviewTxStore) => Promise<T>): Promise<T>;
};

export type CommunityStore = ProfileStore &
  CategoryStore &
  PostStore &
  CommentStore &
  VoteStore &
  SavedPostStore &
  ReportStore &
  BudgetStore &
  ReviewStore;

/**
 * The host's audit writer, bound to one review's transaction client.
 *
 * **Supplied by the host, because the audit table is the host's.** Community
 * writes moderator actions through `CommunityHostPort` and never names
 * NUCarpool's `AdminAuditLog`, so it cannot build that writer over a
 * transaction itself; the host hands over a function that does. The client it
 * is given is the one the host's own `$transaction` created, typed here as
 * only what Community uses of it.
 */
export type ReviewAuditIn = (tx: ReviewTxStore) => ReviewScope["audit"];

/**
 * One review's writes, every one of them over the same transaction client.
 *
 * Exported for `reportResolution.db.test.ts`, which runs a review inside a
 * transaction it holds open, and wraps the scope to inject faults.
 */
export const reviewScopeIn = (
  tx: ReviewTxStore,
  auditIn: ReviewAuditIn,
): ReviewScope => ({
  reports: new PrismaReportRepository(tx),
  hider: new ContentTargetVisibility(
    new PrismaPostVisibility(tx),
    new PrismaCommentVisibility(tx),
  ),
  audit: auditIn(tx),
  profiles: new PrismaProfileSuspensions(tx),
});

/**
 * A moderator review as one interactive transaction (SCRUM-791).
 *
 * Prisma commits when the callback resolves and rolls back when it throws, so
 * a fault anywhere in a review — the hide, the sibling sweep, the audit write
 * — leaves the report `OPEN`, the target as it was, and nothing in the audit
 * log, and a retry starts clean. Spec §6.2 already accepts transactions owned
 * below the service; this one is owned here because it spans three
 * repositories, two of them `content`'s, which no single repository can open.
 */
export const prismaReviewTransactions = (
  store: ReviewStore,
  auditIn: ReviewAuditIn,
): ReviewTransactions => ({
  run: (work) => store.$transaction((tx) => work(reviewScopeIn(tx, auditIn))),
});

export type CommunityServices = {
  profiles: ProfileService;
  posts: PostService;
  comments: CommentService;
  votes: VoteService;
  saved: SavedPostService;
  reports: ReportService;
  moderation: ModerationService;
  /**
   * A reported thread as a moderator sees it, hidden content included and
   * audited (SCRUM-819). Reached only from `moderation.thread`, never from
   * the student reads `posts` and `comments` serve.
   */
  moderatorThreads: ModeratorThreadService;
  /**
   * The per-action write budget.
   *
   * Reached from the `budgeted` middleware in
   * `src/server/router/community/procedures.ts`, and from nowhere else — no
   * other service takes a budget dependency, which is the point of enforcing at
   * the transport tier rather than inside the services.
   */
  budgets: BudgetService;
};

export const createCommunityServices = (
  store: CommunityStore,
  host: CommunityHostPort,
  auditIn: ReviewAuditIn,
): CommunityServices => {
  const profileRepository = new PrismaProfileRepository(store);
  const categoryRepository = new PrismaCategoryRepository(store);
  const postRepository = new PrismaPostRepository(store);
  const commentRepository = new PrismaCommentRepository(store);
  const voteRepository = new PrismaVoteRepository(store);
  const savedPostRepository = new PrismaSavedPostRepository(store);
  const reportRepository = new PrismaReportRepository(store);
  const budgetRepository = new PrismaBudgetRepository(store);

  // `content` gets the read-only reader, never the repository — so it has no
  // way to reach `insert` on someone else's table.
  const profileReader = asProfileReader(profileRepository);

  // The vote and saved-post repositories arrive as the `ViewerVoteReader` and
  // `ViewerSaveReader` interfaces `content` declares, so the feed renders both
  // kinds of viewer state without `content` importing `engagement` — while
  // `engagement` takes only the read-only `PostReader` and `PublicPostReader`.
  // Neither module can reach the other's writes, and no cycle forms. This is
  // the only file that knows both exist.
  //
  // It is named rather than inlined because two things need it: the feed, and
  // the saved list, which renders its page of bookmarks *through* it rather
  // than assembling a second version of a public post.
  const postService = new PostService(
    postRepository,
    categoryRepository,
    profileReader,
    host,
    voteRepository,
    savedPostRepository,
  );

  // `moderation` reaches `content` through this one object: it reads a target
  // as a report subject, and never sees a post or comment repository.
  // `ReportService` takes it as the reader. `ModerationService` takes it only
  // as the read-only `ContentThreadLocator`, to link each queued report to its
  // thread (SCRUM-796). Neither hides through it: a review, and the auto-hide
  // a filing triggers (SCRUM-808), hide through the `ContentTargetVisibility`
  // their transaction builds, under the target's lock.
  const contentTargets = new ContentTargets(postRepository, commentRepository);
  const reviewTransactions = prismaReviewTransactions(store, auditIn);

  return {
    profiles: new ProfileService(profileRepository, host),
    posts: postService,
    comments: new CommentService(
      commentRepository,
      postRepository,
      profileReader,
      host,
    ),
    votes: new VoteService(voteRepository, postRepository, host),
    // The saved list takes `postService` as the `PublicPostReader` that
    // `content` publishes — so the three-way visibility rule, the handles and
    // the slugs are the feed's, not a second copy — and the post *repository*
    // as the read-only `PostReader` that refuses a save on content the caller
    // cannot see. Neither direction reaches the other module's writes.
    saved: new SavedPostService(
      savedPostRepository,
      postRepository,
      postService,
      host,
    ),
    reports: new ReportService(
      reportRepository,
      contentTargets,
      reviewTransactions,
      host,
    ),
    // The queue resolves reporter handles through the read-only
    // `profileReader`, as `content` does, so `moderation` has no way to reach
    // `insert` on someone else's table.
    moderation: new ModerationService(
      reportRepository,
      profileReader,
      contentTargets,
      host,
      reviewTransactions,
    ),
    // `content`'s own repositories, read through the two moderator-only
    // methods and nothing else: the class takes them narrowed to those, so
    // it cannot write, and it cannot reach the student-path reads either.
    moderatorThreads: new ModeratorThreadService(
      postRepository,
      commentRepository,
      categoryRepository,
      profileReader,
      host,
    ),
    budgets: new BudgetService(budgetRepository, host),
  };
};
