/**
 * The domain error hierarchy.
 *
 * **`TRPCError` never appears below the transport layer.** That is not a
 * stylistic preference: it is what lets a service be constructed and exercised
 * in a test with no tRPC, no HTTP and no session. The transport layer maps
 * these to codes in exactly one place — `toTRPCError` in
 * `src/server/router/community/errorMapping.ts`.
 */

import { HOUR_MS } from "../budget/policy";

export type DomainErrorCode =
  | "HANDLE_INVALID"
  | "HANDLE_TAKEN"
  | "PROFILE_EXISTS"
  | "NOT_ELIGIBLE"
  | "NOT_AUTHOR"
  | "CONTENT_UNAVAILABLE"
  | "CATEGORY_UNKNOWN"
  | "TEXT_TOO_LONG"
  | "TEXT_EMPTY"
  | "RATE_LIMITED"
  | "NOT_MODERATOR"
  | "ALREADY_RESOLVED"
  | "DUPLICATE_CONTENT"
  | "SUSPENDED";

export abstract class DomainError extends Error {
  abstract readonly code: DomainErrorCode;

  constructor(message: string) {
    super(message);
    // Without this, `instanceof` fails for subclasses of Error under the
    // ES5 downlevel emit some toolchains still use.
    this.name = new.target.name;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class HandleInvalidError extends DomainError {
  readonly code = "HANDLE_INVALID" as const;
}

export class HandleTakenError extends DomainError {
  readonly code = "HANDLE_TAKEN" as const;
  constructor() {
    super("That handle is already taken.");
  }
}

export class ProfileExistsError extends DomainError {
  readonly code = "PROFILE_EXISTS" as const;
  constructor() {
    super("You already have a community handle.");
  }
}

export class NotEligibleError extends DomainError {
  readonly code = "NOT_ELIGIBLE" as const;
}

export class NotAuthorError extends DomainError {
  readonly code = "NOT_AUTHOR" as const;
  constructor() {
    super("You can only change your own posts.");
  }
}

/**
 * Content that is deleted, hidden, or authored by a block counterpart.
 *
 * **The message is content-shaped on purpose, and the three cases are
 * deliberately indistinguishable.** NUCarpool's `BLOCKED_PAIR_MESSAGE` — "This
 * user isn't available" — is correct on the carpool side, where the
 * counterpart is already named on screen. Reusing it here would be an identity
 * leak: a user could probe each handle in turn and learn, from which ones
 * refused, exactly which handles belong to people they have a block with,
 * turning a block list into a partial handle-to-person map.
 *
 * Transport maps this to NOT_FOUND, not FORBIDDEN, for the same reason.
 */
export class ContentUnavailableError extends DomainError {
  readonly code = "CONTENT_UNAVAILABLE" as const;
  constructor() {
    super("This content isn't available.");
  }
}

export class CategoryUnknownError extends DomainError {
  readonly code = "CATEGORY_UNKNOWN" as const;
  constructor(slug: string) {
    super(`No such category: ${slug}`);
  }
}

export class TextTooLongError extends DomainError {
  readonly code = "TEXT_TOO_LONG" as const;
}

export class TextEmptyError extends DomainError {
  readonly code = "TEXT_EMPTY" as const;
}

/**
 * A per-user, per-action budget spent for this window.
 *
 * **The message names no limit and no reset time, deliberately.** A limit
 * disclosed is a limit designed around: telling a caller it may post ten times
 * an hour, or that the window turns over in eleven minutes, hands an abusive
 * client the two numbers it needs to pace itself to just under the cap forever.
 * See the rate-limiting spec, §9.2.
 *
 * **It does name the window's length (SCRUM-810), which §9.2 originally
 * withheld too.** "Try again later" read as harmless on the reasoning that a
 * legitimate user waits either way — but how long they wait is the thing they
 * can act on, and for `HANDLE_CLAIM` the answer is a day: a student refused at
 * the gate retried every few minutes into a refusal that could not change. The
 * length is no help to an abusive client, who learns it by probing within one
 * window; the count and the reset instant are what pacing needs, and neither is
 * said.
 *
 * **The wait it names is an upper bound, never the reset.** Budgets are fixed
 * buckets (`budget/policy.ts`), so the real reset is the next boundary, which
 * is often sooner — a daily bucket turns over at midnight UTC, the evening in
 * Boston. Waiting one whole window always lands past it, and the window is
 * rounded *up* to whole hours so the sentence stays true. "Tomorrow" was the
 * friendlier word for a day and is wrong both ways: refused at 9pm Eastern, a
 * student who tries at 9am is refused again, and refused at 9am, they could
 * have tried at 7pm the same day.
 *
 * Transport maps this to TOO_MANY_REQUESTS.
 */
export class RateLimitedError extends DomainError {
  readonly code = "RATE_LIMITED" as const;
  /** @param windowMs The spent budget's window, from its `BudgetRule`. */
  constructor(windowMs: number) {
    super(`You're doing that too often. Try again in ${waitFor(windowMs)}.`);
  }
}

/** A window as the wait a person reads, in whole hours rounded up. */
const waitFor = (windowMs: number): string => {
  const hours = Math.max(1, Math.ceil(windowMs / HOUR_MS));
  return hours === 1 ? "an hour" : `${hours} hours`;
};

/**
 * A moderation action attempted by someone who is not a moderator.
 *
 * **The message names the rule, not a remedy.** `NotEligibleError` tells a
 * student to choose a handle because that is something they can do. There is
 * nothing a member can do to become a moderator, so there is nothing to
 * suggest.
 *
 * Transport maps this to FORBIDDEN, following `NotAuthorError` rather than
 * `ContentUnavailableError`. NOT_FOUND exists to hide that a surface is there;
 * it buys nothing here, because the router's shape ships in the client's type
 * graph and the moderation procedures are visible to anyone who reads it.
 */
export class NotModeratorError extends DomainError {
  readonly code = "NOT_MODERATOR" as const;
  constructor() {
    super("Only moderators can do that.");
  }
}

/**
 * A report that someone else has already reviewed.
 *
 * **This is reachable only through the conditional update, never through the
 * prior read.** A service reads the report first and may notice it is resolved,
 * but that read is a convenience for a friendlier early exit: two moderators can
 * both read it as open and both proceed. The conditional update, which only
 * writes while the report is still open, is the arbiter. Whichever update
 * matches no row is the one that lost, and that loss is what raises this error.
 *
 * Transport maps this to CONFLICT: the request was well formed and permitted,
 * and it failed because the state it assumed is gone.
 */
export class AlreadyResolvedError extends DomainError {
  readonly code = "ALREADY_RESOLVED" as const;
  constructor() {
    super("This report has already been reviewed.");
  }
}

/**
 * The same text from the same author, again, inside the duplicate window
 * (spec §8.3, SCRUM-785). See `content/domain/duplicateContent.ts` for what
 * counts as the same text.
 *
 * **The message names no window**, for the reason {@link RateLimitedError}
 * names no limit: a window disclosed is a window an abusive client paces
 * itself to. It reads as a nudge rather than an accusation, because the most
 * likely cause is an honest double submit.
 *
 * **It keeps its budget charge.** A refusal is the caller's action under the
 * charge/refund rule in `budgetEnforcement.ts`, and refunding it would let a
 * flooder probe the guard for free.
 *
 * Transport maps this to CONFLICT: the request was well formed and permitted,
 * and it collides with something the author already wrote.
 */
export class DuplicateContentError extends DomainError {
  readonly code = "DUPLICATE_CONTENT" as const;
  constructor(kind: "post" | "comment") {
    super(
      kind === "post"
        ? "You've already posted this. Change it, or try again later."
        : "You've already replied with this. Change it, or try again later.",
    );
  }
}

/**
 * A member whose profile a moderator has suspended (SCRUM-786).
 *
 * **Its own code rather than `NOT_ELIGIBLE`**, so a client can tell "you have
 * no handle yet", which the handle prompt answers, from "your handle may not
 * write", which nothing on the client can. The message says what happened and
 * no more. It names no moderator and no report, because either would tell the
 * suspended member who complained about them.
 *
 * Transport maps this to FORBIDDEN, as for `NOT_ELIGIBLE`.
 */
export class SuspendedError extends DomainError {
  readonly code = "SUSPENDED" as const;
  constructor() {
    super("Your community account is suspended.");
  }
}
