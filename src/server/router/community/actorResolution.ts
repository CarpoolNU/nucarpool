import type {
  ActorProfile,
  CommunityActor,
  ProfileRef,
} from "../../community/actor";

/**
 * Turns a NextAuth session plus a profile row into a `CommunityActor`.
 *
 * **This is the only place in the system where that conversion happens.**
 * Everything below the transport layer receives the actor as an argument and
 * never reads `ctx.session`, imports `next-auth`, or knows a session exists.
 * That is what keeps authentication, community identity and authorization
 * three separate concerns rather than one tangled check repeated per procedure.
 *
 * Pure, so it is tested with object literals rather than a signed cookie.
 */

export type SessionUser = {
  id: string;
  permission: "USER" | "ADMIN" | "MANAGER";
};

export const resolveActor = (
  user: SessionUser,
  stored: ActorProfile | null,
): CommunityActor => {
  if (!stored) {
    // No handle yet. They may read; they may not write. The handle-claim gate
    // is the only thing this actor can usefully do.
    return { kind: "student", userId: user.id };
  }

  // Built field by field, so `suspended` decides the kind and is not carried
  // on the actor.
  const profile: ProfileRef = { id: stored.id, handle: stored.handle };

  // Before the permission, so a suspension holds whatever the platform role
  // (SCRUM-786). See the `suspended` member of `CommunityActor`.
  if (stored.suspended) {
    return { kind: "suspended", userId: user.id, profile };
  }

  // Moderator is the platform's existing `adminRouter` predicate, deliberately.
  // Community does not define a moderator role of its own — see the spec's
  // unresolved assumptions.
  return user.permission === "USER"
    ? { kind: "member", userId: user.id, profile }
    : { kind: "moderator", userId: user.id, profile };
};
