import type { StoredProfile } from "./ports";

/**
 * A profile as any community member may see it.
 *
 * **This type has no field for `userId`.** That is the enforcement mechanism,
 * not a convention: leaking the platform identity behind a handle is not a
 * matter of forgetting to delete a property, it requires adding a field to a
 * type whose name says it is public. The precedent is `publicUser.ts`'s
 * `convertCarpoolSearchToPublic`.
 *
 * **It has no field for a suspension either.** `byHandle` returns this to
 * every member who looks, and a moderator's decision about someone is not
 * theirs to read. The caller's own suspension travels on `OwnProfile`.
 */
export type PublicProfile = {
  handle: string;
  /** Month granularity. A precise join timestamp is a correlation handle. */
  memberSince: string;
};

export const toPublicProfile = (profile: StoredProfile): PublicProfile => ({
  handle: profile.handle,
  memberSince: profile.dateCreated.toISOString().slice(0, 7),
});

/**
 * The caller's own profile, as `profiles.me` returns it (SCRUM-844).
 *
 * **`suspended` is here so the page can say so before the member tries to
 * write.** Without it, a suspended member saw every composer and control, and
 * learned of the suspension only from the refusal each one returned.
 *
 * **Its own type, not an optional field on `PublicProfile`.** `byHandle` and
 * `me` built the same projection, and a field added to it would have gone to
 * every reader of a profile page. Only `me` builds this one, and `me` answers
 * only about the caller. `profileWireShape.test.ts` pins both halves.
 *
 * A boolean and not the timestamp: when the suspension started is a detail of
 * the moderation record, and nothing on the member's side needs it.
 */
export type OwnProfile = PublicProfile & { suspended: boolean };

export const toOwnProfile = (profile: StoredProfile): OwnProfile => ({
  ...toPublicProfile(profile),
  suspended: profile.suspendedAt !== null,
});
