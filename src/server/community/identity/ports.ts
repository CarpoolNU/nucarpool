/**
 * The persistence contract for community profiles.
 *
 * Services depend on these interfaces, never on Prisma. That inversion is what
 * lets every business rule be tested against an in-memory fake with no
 * database, and what lets the same service run unchanged in the standalone
 * build and in NUCarpool.
 */

export type StoredProfile = {
  id: string;
  userId: string;
  handle: string;
  handleNormalized: string;
  dateCreated: Date;
  /** When a moderator suspended the profile; `null` while it may write. */
  suspendedAt: Date | null;
};

/**
 * The one write `moderation` may make to a profile: suspending it, or lifting
 * a suspension (SCRUM-786).
 *
 * **Its own port, not a method on `ProfileReader` or `ProfileRepository`.**
 * `content` takes the reader and must not gain a write. `moderation` must not
 * gain `insert`. So the capability is handed over alone, the way
 * `ContentTargetHider` hands `moderation` exactly the hide and nothing else of
 * `content`.
 *
 * **The update is conditional, and the condition decides**, as `resolve`
 * decides a review. `suspend` writes only while `suspendedAt` is null and
 * `lift` only while it is set, so each returns whether the profile moved. Two
 * moderators suspending the same profile at once get one `true` and one
 * `false`, and the first suspension's timestamp stands.
 */
export interface ProfileSuspensions {
  suspend(profileId: string, at: Date): Promise<boolean>;
  lift(profileId: string): Promise<boolean>;
}

export type UniqueField = "handleNormalized" | "userId";

/**
 * A uniqueness constraint refused a write.
 *
 * Infrastructure, not domain: it names a database index, so it stops at the
 * service layer, which translates it into whichever domain error fits the
 * operation. It exists because **nothing in this module does check-then-insert**
 * — the index is the arbiter of a concurrent claim, and this is how its verdict
 * gets back to the caller.
 */
export class UniqueViolation extends Error {
  constructor(readonly field: UniqueField) {
    super(`Unique constraint violated: ${field}`);
    this.name = "UniqueViolation";
  }
}

export interface ProfileRepository {
  findByUserId(userId: string): Promise<StoredProfile | null>;

  /** See {@link ProfileReader.findByHandleNormalized}. */
  findByHandleNormalized(normalized: string): Promise<StoredProfile | null>;

  /**
   * Which of these normalized handles are held, as a set of the held ones.
   *
   * **For choosing what to offer, never for deciding a claim.** The handle
   * gate uses it to pick a first-name suffix and a pseudonym nobody has
   * (SCRUM-867), and the answer can be stale by the time the claim arrives.
   * `insert` and its unique index still decide; the service retries a
   * first-name claim that loses that race.
   */
  findTakenHandles(normalized: readonly string[]): Promise<ReadonlySet<string>>;

  /**
   * Throws {@link UniqueViolation} rather than reading first. A new profile
   * is never suspended.
   */
  insert(input: {
    userId: string;
    handle: string;
    handleNormalized: string;
    dateCreated: Date;
  }): Promise<StoredProfile>;
}

/**
 * The read-only view `identity` publishes to other modules.
 *
 * `content` needs to render handles, so it takes this — not
 * `ProfileRepository`, and not the Prisma client. The dependency runs one
 * direction: `identity` knows nothing about posts.
 */
export interface ProfileReader {
  findManyByUserIds(
    userIds: readonly string[],
  ): Promise<ReadonlyMap<string, StoredProfile>>;

  /**
   * One profile by its normalized handle, or `null`.
   *
   * **Takes the normalized form, not the raw one**, so the caller has already
   * run `parseHandle` and this cannot be reached with a string the claim path
   * would have refused. The lookup is on the column that carries uniqueness —
   * see `domain/handle.ts` for why that is not `handle`.
   *
   * **This is the one direction `content` is allowed to ask about identity.**
   * The profile post list needs a handle turned into an author id, and doing
   * it here rather than exposing the id to the client is what keeps spec
   * §13.4's "no procedure maps handle → userId" true.
   */
  findByHandleNormalized(normalized: string): Promise<StoredProfile | null>;
}
