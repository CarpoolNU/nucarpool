import type { CommunityBudgetAction } from "@prisma/client";

/**
 * The line a refused Community budget claim writes (SCRUM-793).
 *
 * Without it a spam wave, or a limit set too tight (SCRUM-746), cannot be told
 * apart from a quiet day: `[trpc].ts` logs only INTERNAL_SERVER_ERROR, and a
 * refusal is deliberately not one.
 *
 * **Same shape and disclosure rules as `errorLog.ts`.** One line, prefixed
 * JSON, so a CloudWatch metric filter or Logs Insights query can match any
 * field; a fixed field set chosen here rather than by the caller; and the
 * *shape* of the event, never its contents. Attributable to a procedure and a
 * budget action, never to a person: no user id, handle, input or content.
 * Nor the limit, which `RateLimitedError` keeps from the client for the reason
 * it states; the window is the action's, so naming the action already does.
 *
 * **No `requestId`, unlike `[trpc-error]`.** There the id is the one the
 * client was shown in a masked 500, which makes it findable. A 429 carries no
 * reference, so a logged id would appear nowhere else — the case `errorLog.ts`
 * declines to invent one for.
 *
 * **Its own prefix, not `[trpc-error]`.** A refusal is the limiter working,
 * and a filter or alarm counting server faults must not count it.
 *
 * Emitted from `enforceBudget` in `procedures.ts` rather than from `[trpc].ts`,
 * because that is where the action is known and where a refused claim is one
 * event by construction.
 */

/** The greppable prefix, alongside `[trpc-error]` and `[csp-report]`. */
export const RATE_LIMIT_LOG_PREFIX = "[community-rate-limit]";

export type RateLimitedFields = {
  /** The procedure refused, e.g. `community.posts.create`. */
  path: string;
  /** `query`, `mutation` or `subscription`. */
  type: string;
  /** The budget that was spent. */
  action: CommunityBudgetAction;
};

/**
 * One line, prefixed and JSON.
 *
 * Builds the payload field by field rather than spreading `fields`, so a
 * caller handing over a wider object cannot widen the line.
 */
export function formatRateLimited(fields: RateLimitedFields): string {
  const payload = {
    path: fields.path,
    type: fields.type,
    code: "TOO_MANY_REQUESTS",
    action: fields.action,
  };

  return `${RATE_LIMIT_LOG_PREFIX} ${JSON.stringify(payload)}`;
}

/**
 * Writes one refusal to the process output.
 *
 * `console.warn` rather than `console.error`: this is expected behaviour, not
 * a fault. Both reach the same deployed log stream. There is no
 * production/development split, unlike `logServerError`, because there is no
 * error object whose message or stack could carry data.
 *
 * @param logger injectable so a test does not have to spy on the console
 */
export function logRateLimited(
  fields: RateLimitedFields,
  logger: (...args: unknown[]) => void = console.warn,
): void {
  logger(formatRateLimited(fields));
}
