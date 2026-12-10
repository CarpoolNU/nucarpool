import type { CommunityBudgetAction } from "@prisma/client";
import { TRPCError } from "@trpc/server";
import { BUDGET_RULES } from "../../community/budget/policy";
import type { BudgetClaim } from "../../community/budget/ports";
import { DomainError, RateLimitedError } from "../../community/shared/errors";
import { DOMAIN_ERROR_CODES } from "./errorMapping";

/**
 * The charge/refund policy, extracted so it is tested as a pure function
 * rather than through a procedure — the precedent `actorResolution.ts` sets.
 *
 * **The rule: charge for what the caller did, refund what the server broke.**
 *
 * This is forced by parent spec §8.2, not chosen freely. The `HANDLE_CLAIM`
 * limit is justified there as bounding handle enumeration *through failed
 * claims*, so a `HANDLE_TAKEN` refusal must keep its charge or the limit bounds
 * nothing. The same reasoning covers `CONTENT_UNAVAILABLE`: §7.2 makes deleted,
 * hidden and blocked-author content indistinguishable precisely so content
 * cannot be probed, and refunding every probe would restore the enumeration
 * channel the error code was shaped to close.
 *
 * **A refusal on the shape of the input costs nothing (SCRUM-802).** The
 * enumeration argument above is about refusals that answer a question about
 * stored data — is this handle taken, is this post there. A refusal on input
 * shape answers none: the rules are static and public, so probing them for
 * free discloses nothing a caller could not read in the client. Charging for
 * them only punished students for typos, and a student who fixed a typo and
 * resubmitted found their hourly limit one short. Two halves, one rule:
 *
 *   - **Zod failures are never claimed.** The budgeted tiers take the input
 *     schema and parse it before the claim — see `procedures.ts` — so a
 *     malformed request never reaches the budget table at all.
 *   - **The domain's own input refusals are refunded** ({@link isInputRefusal}).
 *     `TEXT_EMPTY`, `TEXT_TOO_LONG` and `HANDLE_INVALID` are rules Zod does not
 *     express, so they are thrown inside the handler, after the claim.
 *
 * The refund is safe only because every budgeted service runs those checks
 * before any I/O — so a refunded refusal never follows a write. A service that
 * validated after writing would turn this into a free write.
 */

/**
 * Whether this failure is the server's fault rather than the caller's.
 *
 * Three arms, and the third is the one that is not in spec §5:
 *
 *   - A `DomainError` is a refusal the caller earned. Kept.
 *   - A `TRPCError` is a server fault only at INTERNAL_SERVER_ERROR; every
 *     client code — BAD_REQUEST, NOT_FOUND, CONFLICT, FORBIDDEN — is a refusal.
 *     (BAD_REQUEST is a refusal that is nonetheless refunded, by the separate
 *     {@link isInputRefusal}; this predicate answers only whose fault it was.)
 *   - **A `TRPCError` whose `cause` is a `DomainError` is a refusal too**, at
 *     any code. Spec §5 keeps an explicit `DomainError` arm as belt-and-braces
 *     for a future procedure that forgets `mapDomainErrors`, and that arm alone
 *     cannot fire: tRPC runs everything thrown out of a handler through
 *     `getTRPCErrorFromUnknown`, which wraps a non-`TRPCError` as
 *     INTERNAL_SERVER_ERROR and hangs the original off `cause`. So the exact
 *     case the arm was written for arrives here looking like a server fault,
 *     and would be silently refunded — the failure mode §5 names. Reading
 *     `cause` is what makes the policy hold whether or not the mapping ran.
 *
 * Anything else — a string, `undefined`, a rejected promise with no value — is
 * a server fault, and is checked without assuming it is an object at all.
 */
export const isServerFault = (error: unknown): boolean => {
  if (error instanceof DomainError) return false;
  if (error instanceof TRPCError) {
    if (error.cause instanceof DomainError) return false;
    return error.code === "INTERNAL_SERVER_ERROR";
  }
  return true;
};

/**
 * Whether this failure is a refusal on the shape of the input — the code it
 * reaches the client with is BAD_REQUEST.
 *
 * The domain error decides when there is one, read off `cause` for the same
 * reason {@link isServerFault} reads it: a procedure that forgot
 * `mapDomainErrors` delivers its domain refusal wrapped as
 * INTERNAL_SERVER_ERROR, and that wrapping is not the refusal's code.
 *
 * Every domain code that maps to BAD_REQUEST is an input-shape rule, and
 * `errorMapping.test.ts` pins the list: mapping a new code to BAD_REQUEST makes
 * it refundable, which is a decision to review rather than a side effect.
 */
export const isInputRefusal = (error: unknown): boolean => {
  if (error instanceof DomainError) {
    return DOMAIN_ERROR_CODES[error.code] === "BAD_REQUEST";
  }
  if (error instanceof TRPCError) {
    if (error.cause instanceof DomainError) {
      return isInputRefusal(error.cause);
    }
    return error.code === "BAD_REQUEST";
  }
  return false;
};

/**
 * Runs `run` against a claim, refusing if it was not granted and refunding
 * what the server broke and what the input's shape refused.
 *
 * It throws `RateLimitedError` — a domain error — rather than a `TRPCError`, so
 * this file stays free of transport policy and testable without tRPC. The
 * middleware that calls it maps the refusal at the boundary, as every other
 * domain error in this module is mapped.
 *
 * **The body must reject on failure.** A tRPC middleware's `next()` does not:
 * it catches whatever the handler threw and resolves `{ ok: false, error }`.
 * The caller is responsible for turning that back into a rejection — see
 * `procedures.ts` — because a `runWithClaim` that silently accepted a failed
 * result would refund nothing and look exactly like one that worked.
 */
export const runWithClaim = async <T>(
  claim: BudgetClaim,
  action: CommunityBudgetAction,
  run: () => Promise<T>,
): Promise<T> => {
  if (!claim.claimed) {
    // The window comes from the same rule the claim was counted under, so the
    // wait the refusal names cannot drift from the bucket that refused it.
    throw new RateLimitedError(BUDGET_RULES[action].windowMs);
  }

  try {
    return await run();
  } catch (error) {
    if (isServerFault(error) || isInputRefusal(error)) {
      await claim.refund();
    }
    throw error;
  }
};
