import {
  NotEligibleError,
  NotModeratorError,
  SuspendedError,
} from "./shared/errors";

/**
 * Who is acting, as Community understands it.
 *
 * **This is where authentication, community identity and authorization stop
 * being the same question.** NextAuth answers "which NUCarpool user is this";
 * `CommunityProfile` answers "who are they here"; the policies below answer
 * "what may they do". Keeping them apart is what makes the pseudonymity
 * guarantee auditable rather than aspirational.
 *
 * **Transport is the only layer that builds one of these.** Nothing below it
 * reads `ctx.session`, imports `next-auth`, or knows a session exists.
 *
 * **The union is also the extension point for account restriction**, and
 * `suspended` is the first use of it (SCRUM-786). A moderator suspends a
 * profile, and `resolveActor` then yields this fourth `kind` instead of
 * `member` or `moderator`. It is not a `Member`, so every write path typed
 * against `Member` refuses it without an `if` of its own — which is the point
 * of a discriminated union rather than a bag of booleans.
 */

/** The handle, and nothing platform-derived. */
export type ProfileRef = {
  id: string;
  handle: string;
};

/**
 * A profile as `resolveActor` needs it: the handle, and whether a moderator
 * has suspended it. `suspended` decides the actor's `kind`. It is not carried
 * on the actor, which holds only the `ProfileRef`.
 */
export type ActorProfile = ProfileRef & { suspended: boolean };

export type CommunityActor =
  | { kind: "student"; userId: string }
  | { kind: "member"; userId: string; profile: ProfileRef }
  | { kind: "moderator"; userId: string; profile: ProfileRef }
  /**
   * Has a handle that a moderator has suspended (SCRUM-786). Reads what a
   * student reads and writes nothing. This holds whatever the platform
   * permission: a suspension is a decision about this profile, so a suspended
   * moderator account does not moderate either.
   */
  | { kind: "suspended"; userId: string; profile: ProfileRef };

/**
 * An actor who may write. `canCreatePost(actor: Member)` cannot be called with
 * a `student` — it does not compile, which is the whole point of the tier
 * being a type rather than an `if` repeated across every write procedure.
 */
export type Member = Extract<CommunityActor, { kind: "member" | "moderator" }>;

export const isMember = (actor: CommunityActor): actor is Member =>
  actor.kind === "member" || actor.kind === "moderator";

export type Moderator = Extract<CommunityActor, { kind: "moderator" }>;

export const isModerator = (actor: CommunityActor): actor is Moderator =>
  actor.kind === "moderator";

/**
 * Narrows to `Member` or refuses.
 *
 * A student's refusal names the remedy rather than the rule, because they have
 * one: claim a handle. A suspended profile gets its own refusal, because
 * telling someone who already has a handle to choose one would be false.
 */
export const requireMember = (actor: CommunityActor): Member => {
  if (actor.kind === "suspended") {
    throw new SuspendedError();
  }
  if (!isMember(actor)) {
    throw new NotEligibleError("Choose a community handle before posting.");
  }
  return actor;
};

/**
 * Narrows to `Moderator` or refuses.
 *
 * **This is a runtime check, not a compile-time one.** No moderation function
 * takes a `Moderator` parameter: `ModerationService.queue` and `.review` take
 * `CommunityActor` and narrow it themselves, so a handler that skips this call
 * still compiles. The tier is enforced twice, at the procedure and again in the
 * service, which is deliberate defence in depth across the layer boundary —
 * removing either check on the belief that the compiler backs the other would
 * leave one layer holding the whole rule. The refusal names the rule rather
 * than a remedy, because there is nothing a member can do to become a
 * moderator. Moderator status follows the platform's own predicate, which
 * `resolveActor` applies: ADMIN and MANAGER alike.
 */
export const requireModerator = (actor: CommunityActor): Moderator => {
  if (!isModerator(actor)) {
    throw new NotModeratorError();
  }
  return actor;
};

/** Authors may change their own content; moderators may act on any. */
export const canModifyContent = (actor: Member, authorId: string): boolean =>
  actor.userId === authorId || isModerator(actor);
