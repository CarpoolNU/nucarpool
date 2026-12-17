import type { CommunityBudgetAction } from "@prisma/client";

/**
 * The per-user, per-action caps and the window arithmetic they are counted in.
 *
 * Pure, and deliberately one file. Everything in this module that is a *policy*
 * decision lives here; the repository below it only executes. That split is what
 * lets a limit be retuned without touching SQL, and the SQL be read without
 * reasoning about windows.
 *
 * **Fixed buckets, not a sliding window.** Parent spec §8.1 settles this: a
 * sliding window needs a row per action to count over, which cannot be claimed
 * in a single statement — so the claim would stop being atomic, which is the one
 * property the whole design rests on. The cost of fixed buckets is that a caller
 * who spends a full budget at the end of one window and another at the start of
 * the next gets twice the limit inside one window's length. That is a bounded
 * burst, and a bounded failure is the trade this design makes for an atomic
 * claim.
 *
 * **The numbers below are assumptions.** Parent spec §8.2 says so plainly:
 * there is no traffic data, and these are starting points to be tuned against
 * staging. They are kept in one table with their rationale attached so that
 * tuning is a one-file edit.
 *
 * **Tuning them is SCRUM-746, and it must be decided before the flag is on in
 * production.** The evidence is the `community_action_budget` rows on
 * staging: each row is one user's count for one action in one bucket, so the
 * distribution of `count` per action is the per-window usage directly. A
 * read-only aggregate shows it without touching anyone's identity:
 *
 *     SELECT action,
 *            COUNT(*)                AS buckets,
 *            COUNT(DISTINCT user_id) AS users,
 *            MAX(count)              AS max_per_window,
 *            ROUND(AVG(count), 1)    AS mean_per_window
 *     FROM community_action_budget
 *     GROUP BY action;
 *
 * Read it with two cautions. `count` is net of refunds and never exceeds the
 * limit, because the claim only increments below it and a refused claim
 * writes nothing — so a bucket sitting at its limit means that user reached
 * the cap, not how far past it they wanted to go. And staging
 * traffic is the team's, not students', so it can show a limit is too tight
 * for real use but cannot show one is loose enough. The nearest carpool
 * precedent is `EMAILS_PER_BUDGET_WINDOW` in `src/server/db/emailBudget.ts`:
 * 20 an hour, across every kind of mail.
 */

export type BudgetRule = {
  /** Actions allowed per window. Assumed to be at least one. */
  limit: number;
  /** The window length, which also fixes where the bucket boundaries fall. */
  windowMs: number;
};

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

/**
 * Every action, with the limit and window from parent spec §8.2.
 *
 * **Typed as a total `Record`, so the compiler keeps it exhaustive.** Adding a
 * member to `CommunityBudgetAction` is then a compile error here rather than a
 * silently unbudgeted action. Every member is wired to a procedure today, so
 * every entry below is live the moment the flag is on.
 */
export const BUDGET_RULES: Record<CommunityBudgetAction, BudgetRule> = {
  /**
   * Bounds handle enumeration through *failed* claims, which is why a refused
   * claim keeps its charge. The window is a day rather than an hour because
   * choosing a handle is a once-ever act: five attempts is generous for a
   * person settling on a name and useless for probing a namespace.
   */
  HANDLE_CLAIM: { limit: 5, windowMs: DAY_MS },

  /** Well above a heavy legitimate user; a flood is what this stops. */
  POST_CREATE: { limit: 10, windowMs: HOUR_MS },

  /**
   * Conversation is the product, so this is anti-flood only and is set high
   * enough that a busy thread never meets it.
   */
  COMMENT_CREATE: { limit: 60, windowMs: HOUR_MS },

  /**
   * Bounds automated vote traffic. `unvote` draws from this same bucket — see
   * `votes.ts` — so a vote/unvote cycle spends two and a hundred cycles an hour
   * exhausts it.
   */
  VOTE: { limit: 200, windowMs: HOUR_MS },

  /** Same reasoning as `VOTE`; `unsave` draws from this bucket too. */
  SAVE: { limit: 200, windowMs: HOUR_MS },

  /**
   * Bounds mass-reporting used as harassment. Claimed by `reports.create`.
   *
   * A day rather than an hour because every report costs a moderator's
   * attention, and twenty is far past what one honest person files in a day.
   * Reporting the same target twice is already stopped by the unique
   * reporter-target constraint, so this cap only has to bound breadth: one
   * account reporting many different posts.
   */
  REPORT_CREATE: { limit: 20, windowMs: DAY_MS },

  /**
   * Post and comment edits, both drawing from one bucket.
   *
   * **One action for two content types**, following `VOTE` and `SAVE`, which
   * each cover a pair: the thing being bounded is edit churn, and splitting it
   * would let a script alternate post and comment edits to get twice the cap.
   *
   * Set generously, because editing is overwhelmingly a typo fix and a person
   * correcting themselves must not be refused. What this stops is the one
   * abuse the edit path adds that `POST_CREATE` does not already cover: a
   * reported post whose body is rewritten repeatedly to outrun a moderator
   * reading it — the `contentSnapshot` on a report is what makes that
   * pointless, and this is what makes it slow.
   */
  CONTENT_EDIT: { limit: 60, windowMs: HOUR_MS },

  /**
   * Post and comment deletions, in one bucket for `CONTENT_EDIT`'s reason.
   *
   * **Deliberately above `POST_CREATE` and well below `COMMENT_CREATE`.**
   * Removing your own writing is the one action a person must always be able
   * to take, so the cap is set where no honest user reaches it; a delete also
   * cannot amplify anything, because the content it removes was already capped
   * on the way in.
   */
  CONTENT_DELETE: { limit: 60, windowMs: HOUR_MS },

  /**
   * A `posts.list` call carrying a search term, one charge per page
   * (SCRUM-809). The plain feed shares the procedure and draws nothing; see
   * `posts.ts`.
   *
   * **The only budgeted read**, because it is the only read whose cost grows
   * with the table rather than with the page. A search is `LIKE '%term%'` on
   * title and body, and no index serves a leading wildcard, so with no
   * category chosen every call reads every post. A term that matches nothing
   * is the worst case, since it reads the whole table and stops at no limit.
   *
   * **The limit keeps no-match searches from being repeated freely; it does
   * not make search cheap.** 120 an hour is two a minute held for an hour, far
   * past a person reading results, so nobody honest meets it. What it bounds is
   * load per account, not total load, which still grows with posts times
   * searchers. The fix for that is a FULLTEXT index, and SCRUM-809 records the
   * post count at which it is due.
   *
   * **A refused search keeps its charge** under `runWithClaim`'s rule, except
   * for a server fault or an input refusal. So an unknown category still
   * costs one. That matches every other action here, and it is cheap to
   * accept: a search that turns out to be a typo costs one of 120.
   */
  SEARCH: { limit: 120, windowMs: HOUR_MS },

  /**
   * A `profiles.handleChoices` call: the handle gate opening, or "Give me
   * another" asking for a fresh pseudonym (SCRUM-867).
   *
   * **Its own bucket, not `HANDLE_CLAIM`'s.** A suggestion claims nothing, so
   * charging it to the five-a-day claim budget would let a student who
   * browsed a few pseudonyms lock themselves out of claiming one. What it
   * still needs bounding for is the one thing it reveals: each answer is a
   * handle nobody holds, read from the profile table. Thirty an hour is far
   * past a person choosing a name and too slow to sweep a namespace of about
   * 130,000 pseudonyms.
   */
  HANDLE_SUGGEST: { limit: 30, windowMs: HOUR_MS },
};

/**
 * The bucket `now` falls in, floored to `windowMs`.
 *
 * Flooring epoch milliseconds — rather than zeroing calendar fields — is what
 * makes every user share one boundary, so a bucket row is addressable by its
 * key without reading anything first. That is the precondition for the claim
 * being one statement.
 *
 * The window arrives as an argument instead of being read from the table, so
 * the arithmetic is testable on its own. A day floors to midnight UTC because
 * the epoch itself begins at midnight UTC; it is not a rolling 24 hours, and
 * parent spec §8.2's "24h" means the former.
 */
export const budgetWindowStart = (now: Date, windowMs: number): Date =>
  new Date(Math.floor(now.getTime() / windowMs) * windowMs);
