import { TRPCError } from "@trpc/server";
import type { CommunityBudgetAction } from "@prisma/client";
import type { z } from "zod";
import { protectedRouter } from "../createRouter";
import {
  requireMember,
  requireModerator,
  type CommunityActor,
  type Member,
  type Moderator,
} from "../../community/actor";
import type { BudgetService } from "../../community/budget/service";
import { resolveActor } from "./actorResolution";
import { runWithClaim } from "./budgetEnforcement";
import { toTRPCError } from "./errorMapping";
import { logRateLimited } from "./rateLimitLog";

/**
 * The community procedure tiers.
 *
 * They extend NUCarpool's existing `protectedRouter`, so "is there a session"
 * stays the platform's answer and is not re-implemented here. What these add
 * is the tier: **reading requires a signed-in student, writing requires a
 * member** — someone who has claimed a handle — **and moderating requires a
 * moderator**.
 *
 * Resolving the actor once in middleware, rather than in each procedure, is
 * what makes the tier a property of the procedure's *type*: a handler built on
 * `communityMemberProcedure` receives a `Member`, so a policy function that
 * takes a `Member` cannot be called with someone who has no handle. The
 * moderator tier is the same argument one step further: a handler on
 * `communityModeratorProcedure` receives a `Moderator`.
 */

const withActor = protectedRouter.use(async ({ ctx, next }) => {
  const user = ctx.session?.user;
  // `?.id` because NUCarpool's `next-auth.d.ts` declares `id` optional. A
  // session that cannot name its user cannot name an actor either.
  if (!user?.id) {
    throw new TRPCError({ code: "UNAUTHORIZED" });
  }

  const profile = await ctx.community.profiles.profileRef(user.id);
  const actor = resolveActor(
    { id: user.id, permission: user.permission },
    profile,
  );

  return next({ ctx: { ...ctx, actor } });
});

/**
 * Any signed-in student. Reads only.
 *
 * **It does not check onboarding or terms, by decision (SCRUM-803).** A
 * never-onboarded account can call `posts.list` and get the feed, although
 * `communityPageGuard` sends that account to `/profile/setup` instead of
 * rendering the page. That gap is intended:
 *
 *   - Onboarding is carpool setup (role, schedule, the two locations) and says
 *     nothing about whether someone may read Community.
 *   - Community content is written for any signed-in Northeastern account, so
 *     refusing one of them hides nothing.
 *   - No other platform read gates on onboarding; `protectedRouter` is the whole
 *     check across `user.*`.
 *   - The page guard routes people; it is not policy.
 *
 * Taking part is where standing matters, and it is checked there: when a
 * handle is claimed (`ProfileService.create`), and on every member-tier call
 * below. `procedureAuthorization.test.ts` pins both halves.
 */
export const communityStudentProcedure = withActor;

/**
 * Has claimed a handle, and is still in good standing. Every write path builds
 * on this.
 *
 * **The standing is re-read on every call (SCRUM-803).** A handle is claimed
 * once, but terms can go stale after that, so passing the check at claim time
 * proves nothing later. The check covers the member-tier reads
 * (`profiles.byHandle`, `profiles.posts`, `saved.list`) as well as the writes,
 * so "member" means a participant in good standing. A user in that state is
 * already behind `ComplianceGate` on every page.
 *
 * **A suspended profile is refused here too (SCRUM-786)**, by `requireMember`,
 * with its own message rather than the handle prompt. The suspension rides on
 * the profile read `withActor` already makes, so it costs nothing extra.
 *
 * **The order is the cheap refusal first, then the read.** A student gets the
 * handle prompt without a `user` read. Both checks run here, before `.input()`
 * parses anything and before a budgeted tier claims a slot, so a refused call
 * costs no budget.
 *
 * The moderator tier does not call this; see the note there.
 */
export const communityMemberProcedure = withActor.use(async ({ ctx, next }) => {
  let member: Member;
  try {
    member = requireMember(ctx.actor satisfies CommunityActor);
    await ctx.community.profiles.requireStanding(member.userId);
  } catch (error) {
    return toTRPCError(error);
  }
  return next({ ctx: { ...ctx, actor: member } });
});

/**
 * Moderator-only. The two moderation procedures build on this.
 *
 * It narrows from the student-tier actor rather than from the member tier:
 * `requireModerator` takes any `CommunityActor`, and `resolveActor`
 * only yields a moderator for someone who already has a handle, so a member
 * step in front would add nothing. Anyone who is not a moderator, including a
 * student, is refused here as `FORBIDDEN` rather than given the handle prompt
 * `requireMember` gives: for a member, a handle is not the missing step.
 *
 * **The one exception is a platform admin who has not yet claimed a handle**,
 * and it is the only refusal in this file that names a remedy.
 * `resolveActor` makes them a `student`, so they are refused here although
 * claiming a handle would let them moderate — and "Only moderators can do
 * that." is false to exactly the person who sees it, since by the platform's
 * predicate they already are one. The tier does not move: it is still
 * `FORBIDDEN`, and a member still gets the refusal that names the rule,
 * because for a member there is no step to take.
 *
 * **Reading `permission` here is not a leak of the session downward.** This is
 * the transport layer, the one place that is allowed to know a session exists;
 * what it must not do is pass `permission` on, and it does not — only the
 * sentence changes, and `ctx.actor` is unchanged. The distinction cannot be
 * made from the actor alone, which collapses "admin without a handle" and
 * "student" into one `kind` by design.
 *
 * **It does not re-read standing, unlike the member tier (SCRUM-803).**
 * Moderating is platform-admin work, and `adminRouter` checks no terms either,
 * so a moderator with stale terms can still clear the queue. Anything a
 * moderator *posts* still goes through the member tier, because a `Moderator`
 * is a `Member`.
 */
export const communityModeratorProcedure = withActor.use(({ ctx, next }) => {
  let moderator: Moderator;
  try {
    moderator = requireModerator(ctx.actor satisfies CommunityActor);
  } catch (error) {
    if (
      ctx.actor.kind === "student" &&
      ctx.session?.user !== undefined &&
      ctx.session.user.permission !== "USER"
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Claim a community handle before moderating.",
      });
    }
    return toTRPCError(error);
  }
  return next({ ctx: { ...ctx, actor: moderator } });
});

/**
 * What `next()` resolves to, as much of it as this file needs.
 *
 * Deliberately structural rather than tRPC's own `MiddlewareResult`, which is
 * marked internal: the two properties below are the entire contract this cares
 * about, and a tier's concrete result type still flows through unchanged.
 */
type NextResult = { ok: true } | { ok: false; error: unknown };

/**
 * The shared middleware body: claim, run, map.
 *
 * **`next()` is turned back into a throw before `runWithClaim` sees it.** A tRPC
 * middleware's `next()` does not reject when the handler throws — it catches and
 * resolves `{ ok: false, error }`. Written the way the design's §4 writes it,
 * `try { return await next() } catch`, the refund arm would be unreachable and
 * every server fault would silently cost the caller a charge.
 *
 * **The refusal is mapped here, not thrown raw.** `runWithClaim` throws a
 * `RateLimitedError` so that it stays free of transport policy, but a domain
 * error leaving a middleware is wrapped as INTERNAL_SERVER_ERROR by tRPC — a
 * refused write would reach the client as a 500 rather than TOO_MANY_REQUESTS.
 * `toTRPCError` maps it and rethrows everything else untouched, so a genuine
 * fault still reaches NUCarpool's error masking unchanged. (The scaffold
 * `createRouter.ts` in this repo deliberately has none; the masking is the
 * merge target's, and that is where this matters.)
 */
const enforceBudget = async <TResult extends NextResult>(
  budgets: BudgetService,
  userId: string,
  action: CommunityBudgetAction,
  procedure: { path: string; type: string },
  next: () => Promise<TResult>,
): Promise<TResult> => {
  const claim = await budgets.claim(userId, action);
  if (!claim.claimed) {
    // The one place a refusal is known together with its action, and reached
    // once per call — so one refused call is one line (SCRUM-793). `userId`
    // is deliberately not passed; see `rateLimitLog.ts`.
    logRateLimited({ path: procedure.path, type: procedure.type, action });
  }
  try {
    return await runWithClaim(claim, action, async () => {
      const result = await next();
      if (!result.ok) {
        throw result.error;
      }
      return result;
    });
  } catch (error) {
    return toTRPCError(error);
  }
};

/**
 * Budgeted tiers. The action is the only argument; its limit and window come
 * from `BUDGET_RULES`.
 *
 * **A budget is the same kind of fact as the actor**, so it is resolved in
 * middleware for the reason stated at the top of this file: it makes the cap a
 * property of the procedure rather than a check each handler has to remember,
 * and a write procedure that forgets it is visible here at the router instead
 * of silently unbounded. It also keeps every service free of a budget
 * dependency, so no existing service test needs a new fake.
 *
 * **Composed onto a tier rather than fixed to the member tier**, which corrects
 * the design's §4. §4 builds `budgeted` on `communityMemberProcedure` and §7
 * budgets the handle claim — but claiming a handle is *what makes someone a
 * member*, so that one procedure is and must remain student-tier. The guarantee
 * §4 actually wanted still holds: every `CommunityActor` carries a `userId`, and
 * all three tiers extend `protectedRouter`, so anonymous traffic never reaches
 * the budget table.
 *
 * **They take the input schema, and parse it before claiming (SCRUM-802).**
 * tRPC runs `.input()` and `.use()` in the order they are chained, so
 * `budgetedMember(action).input(schema)` claimed first — and a request Zod
 * refused had already spent a slot, which a student who fixed a typo found
 * when their tenth post of the hour came back 429. Taking the schema here makes
 * the order a property of the builder rather than of each call site. **Do not
 * chain a further `.input()` onto the result**: tRPC would merge it, but parse
 * it after the claim, which is the bug this fixes. The claim still precedes
 * the handler, and so every database write. Why a free validation probe is
 * acceptable is in `budgetEnforcement.ts`.
 *
 * **The two differ only in which tier they call `.use()` on**, and that is not
 * stylistic. Factoring the builder out behind a generic parameter widens
 * `ctx.actor` back to `CommunityActor`, because a generic body resolves `.use()`
 * against its constraint — which would quietly undo the member tier's whole
 * purpose and make `ctx.community.votes.vote(ctx.actor, …)` stop compiling.
 * (The schema's generic is safe for that reason: it constrains the input, and
 * the tier is still named concretely.)
 *
 * **`budgetedStudent` can also take `when`, which charges only the calls it
 * accepts (SCRUM-809).** It exists for `posts.list`, which is the feed and the
 * search in one procedure by design. Only the search is expensive enough to
 * bound. `when` sees the parsed input, so it runs after Zod and before the
 * claim. A call it declines goes straight to the handler: no claim, no
 * refund, no log line. Without `when`, every call is charged, as before.
 */
export const budgetedStudent = <TInput extends z.ZodType>(
  action: CommunityBudgetAction,
  input: TInput,
  options: { when?: (input: z.output<TInput>) => boolean } = {},
) =>
  communityStudentProcedure
    .input(input)
    .use(({ ctx, next, path, type, input: parsed }) =>
      // tRPC types `parsed` as its own `inferParser<TInput>["out"]`, which is
      // `z.output<TInput>` for a Zod schema but cannot be shown equal while
      // `TInput` is generic. The only named form lives in tRPC's
      // `unstable-core-do-not-import`, so this asserts the equality instead.
      options.when && !options.when(parsed as z.output<TInput>)
        ? next()
        : enforceBudget(
            ctx.community.budgets,
            ctx.actor.userId,
            action,
            { path, type },
            next,
          ),
    );

export const budgetedMember = <TInput extends z.ZodType>(
  action: CommunityBudgetAction,
  input: TInput,
) =>
  communityMemberProcedure
    .input(input)
    .use(({ ctx, next, path, type }) =>
      enforceBudget(
        ctx.community.budgets,
        ctx.actor.userId,
        action,
        { path, type },
        next,
      ),
    );

/**
 * Runs a service call, translating domain errors at the boundary.
 *
 * Every procedure body goes through this, so `toTRPCError` is reached from one
 * place per procedure and a service can never leak a `DomainError` to the wire.
 */
export const mapDomainErrors = async <T>(run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    return toTRPCError(error);
  }
};
