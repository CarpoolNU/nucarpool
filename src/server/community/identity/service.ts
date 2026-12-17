import { randomInt } from "crypto";
import type { CommunityHostPort } from "../host/CommunityHostPort";
import type { ActorProfile, CommunityActor, Member } from "../actor";
import {
  HandleInvalidError,
  HandleTakenError,
  NotEligibleError,
  ProfileExistsError,
} from "../shared/errors";
import { parseHandle, type ParsedHandle } from "./domain/handle";
import {
  firstNameBase,
  firstNameCandidate,
  firstNameOf,
  isFirstNameUsable,
} from "./domain/firstNameHandle";
import {
  generatePseudonym,
  isPseudonym,
  type RandomIndex,
} from "./domain/pseudonym";
import { requireVisibleProfile } from "./visibleProfile";
import {
  toOwnProfile,
  toPublicProfile,
  type OwnProfile,
  type PublicProfile,
} from "./public";
import {
  UniqueViolation,
  type ProfileReader,
  type ProfileRepository,
  type StoredProfile,
} from "./ports";

/**
 * What a student may claim (SCRUM-867): their first name, which the server
 * derives, or one of the pseudonyms the server generates. There is no third
 * kind, so there is no way to claim a handle typed by hand.
 */
export type HandleChoice =
  { kind: "firstName" } | { kind: "pseudonym"; handle: string };

/**
 * What the handle gate previews. `firstName` is `null` when the student's
 * first name leaves no usable characters (a name written entirely in another
 * script) or is a word kept for staff, and the gate then offers only the
 * pseudonym.
 */
export type HandleChoices = {
  firstName: string | null;
  pseudonym: string;
};

/** Shown when the first-name option cannot produce a handle. */
export const FIRST_NAME_UNUSABLE_MESSAGE =
  "Your first name can't be made into a handle. Choose a pseudonym instead.";

/** Shown when a pseudonym claim carries something the generator never makes. */
export const NOT_A_PSEUDONYM_MESSAGE =
  "Choose one of the suggested pseudonyms.";

/**
 * Suffixes checked per lookup when numbering a first name, and the highest
 * number tried. A name held 500 times over is past anything this community
 * will see; past it, the claim is refused as taken rather than looping.
 */
const FIRST_NAME_BATCH = 25;
const FIRST_NAME_MAX_NUMBER = 500;

/**
 * How many times a first-name claim recomputes its suffix after losing a
 * race on the unique index. Each loss means somebody else took that number in
 * the moment between the lookup and the insert, so a second loss in a row is
 * already rare.
 */
const FIRST_NAME_CLAIM_ATTEMPTS = 5;

/**
 * Pseudonyms drawn per lookup, and lookups made, before giving up. About
 * 130,000 pseudonyms exist, so eight drawn at once all being taken would need
 * the community to hold most of them.
 */
const PSEUDONYM_BATCH = 8;
const PSEUDONYM_ROUNDS = 3;

/** `crypto.randomInt`, in the shape the generator takes. */
const secureRandomIndex: RandomIndex = (bound) => randomInt(bound);

/**
 * Claiming and reading community handles.
 *
 * Knows nothing about tRPC, HTTP, sessions or Prisma. It takes an actor, a
 * repository and a host port, which is why its tests need none of those either.
 */
export class ProfileService {
  constructor(
    private readonly profiles: ProfileRepository,
    private readonly host: CommunityHostPort,
    /** Injected so a test can fix the pseudonyms it is offered. */
    private readonly random: RandomIndex = secureRandomIndex,
  ) {}

  /**
   * The actor's handle, and whether it is suspended, for `resolveActor`.
   *
   * Returns an `ActorProfile` rather than the stored row so the transport
   * layer never handles a storage type. It has no business knowing that
   * `handleNormalized` exists, or when a suspension began.
   */
  async profileRef(userId: string): Promise<ActorProfile | null> {
    const stored = await this.profiles.findByUserId(userId);
    return stored
      ? {
          id: stored.id,
          handle: stored.handle,
          suspended: stored.suspendedAt !== null,
        }
      : null;
  }

  /**
   * Refuses an account that may not take part: no platform row, not onboarded,
   * or terms not accepted.
   *
   * **One rule, read in two places (SCRUM-803).** `create` applies it when a
   * handle is claimed, and the member tier in
   * `src/server/router/community/procedures.ts` applies it again on every
   * member-tier call. A claimed handle used to be the only checkpoint, so a
   * member whose terms later went stale kept writing. That matters once
   * `TERMS_REQUIRE_REACCEPTANCE_ON_UPDATE` is switched on. Both callers read the
   * same function, so the two cannot drift apart.
   *
   * The standing comes from the host, which memoizes it per request, so the
   * check costs at most one `user` read per request, however often it runs.
   *
   * **The student tier deliberately does not call this.** Reading the feed
   * needs only a session; the decision and its reasons are recorded on
   * `communityStudentProcedure`.
   */
  async requireStanding(userId: string): Promise<void> {
    const standing = await this.host.getAccountStanding(userId);
    if (!standing.exists) {
      throw new NotEligibleError("Account not found.");
    }
    if (!standing.isOnboarded) {
      throw new NotEligibleError("Finish setting up your profile first.");
    }
    if (!standing.termsAccepted) {
      throw new NotEligibleError("Accept the terms of use first.");
    }
  }

  /**
   * The caller's own profile, with whether a moderator has suspended it
   * (SCRUM-844). See `OwnProfile` for why only this read carries that.
   *
   * Read from the profile row rather than from `actor.kind`, which says the
   * same thing: this is the one read every page makes, and it should answer
   * from storage whatever tier it is called on.
   */
  async me(actor: CommunityActor): Promise<OwnProfile | null> {
    const stored = await this.profiles.findByUserId(actor.userId);
    return stored ? toOwnProfile(stored) : null;
  }

  /**
   * Somebody else's profile, by handle.
   *
   * **`Member`, not `CommunityActor`, and that is the tier made into a type.**
   * Every other read in this module is open to a signed-in student, because
   * browsing a feed is what you do before deciding to take part. Gathering one
   * person's whole output is a different capability: requiring the viewer to
   * have claimed a handle means the person doing the looking is exactly as
   * identifiable inside this community as the person being looked at. The
   * symmetry is the justification, so the signature carries it.
   *
   * **Returns the profile and nothing derived from it.** No post count, no
   * votes received, nothing from the NUCarpool `User` — see `public.ts` for
   * why `PublicProfile` having no field for them is the mechanism rather than
   * the convention.
   */
  async byHandle(actor: Member, handle: string): Promise<PublicProfile> {
    const { profile } = await requireVisibleProfile(
      this.profiles,
      this.host,
      actor.userId,
      handle,
    );
    return toPublicProfile(profile);
  }

  /**
   * The two handles the gate offers: the student's first name, numbered past
   * anyone who already holds it, and a pseudonym nobody holds (SCRUM-867).
   *
   * **A preview, not a reservation.** Either can be taken before the claim
   * arrives. The first-name claim derives its handle again and renumbers; a
   * pseudonym claim that lost its handle is refused as taken, and the gate
   * offers another.
   *
   * **It does not check standing**, unlike `create`. It reads only the
   * caller's own names and the profile table, and the student tier's decision
   * not to read standing (`communityStudentProcedure`) covers it. Claiming
   * still checks.
   */
  async handleChoices(actor: CommunityActor): Promise<HandleChoices> {
    if (actor.kind !== "student") {
      throw new ProfileExistsError();
    }

    const base = await this.firstNameBaseFor(actor.userId);
    const [firstName, pseudonym] = await Promise.all([
      isFirstNameUsable(base) ? this.lowestFreeFirstName(base) : null,
      this.freePseudonym(),
    ]);
    return {
      firstName: firstName?.display ?? null,
      pseudonym: pseudonym.display,
    };
  }

  /**
   * Claims a handle for an actor who does not yet have one.
   *
   * **There is no check-then-insert.** Reading "is this handle free?" and then
   * inserting leaves a window in which two sessions both read free and both
   * insert; the loser would get an unhandled database error rather than a
   * refusal it can show. Instead the insert goes straight in and the unique
   * index decides, which is correct under any amount of concurrency because the
   * index is the only arbiter either session consults.
   *
   * The first-name option does read first, to choose a number, but the read
   * only proposes. The index still decides, and a lost race renumbers and
   * tries again instead of refusing (SCRUM-867), because the student asked
   * for their name and not for a particular number.
   */
  async create(
    actor: CommunityActor,
    choice: HandleChoice,
  ): Promise<PublicProfile> {
    // The actor type already carries this fact: every kind but `student` has a
    // profile. A suspended one included, so a suspension cannot be shed by
    // claiming a second handle; the unique `userId` index would refuse that
    // too, but this says so without an insert.
    if (actor.kind !== "student") {
      throw new ProfileExistsError();
    }

    if (choice.kind === "pseudonym") {
      // Validation first, before any I/O. It is pure, and a refusal costs
      // nothing to say early: the grammar is public.
      if (!isPseudonym(choice.handle)) {
        throw new HandleInvalidError(NOT_A_PSEUDONYM_MESSAGE);
      }
      const parsed = parseHandle(choice.handle);
      await this.requireStanding(actor.userId);
      return this.insertProfile(actor.userId, parsed);
    }

    await this.requireStanding(actor.userId);
    const base = await this.firstNameBaseFor(actor.userId);
    if (!isFirstNameUsable(base)) {
      throw new HandleInvalidError(FIRST_NAME_UNUSABLE_MESSAGE);
    }

    for (let attempt = 0; attempt < FIRST_NAME_CLAIM_ATTEMPTS; attempt++) {
      const parsed = await this.lowestFreeFirstName(base);
      try {
        return await this.insertProfile(actor.userId, parsed);
      } catch (error) {
        if (error instanceof HandleTakenError) {
          continue;
        }
        throw error;
      }
    }
    throw new HandleTakenError();
  }

  /**
   * Inserts the profile and translates a unique-index refusal.
   *
   * Which index refused decides which refusal the caller sees. Both are
   * reachable concurrently: two sessions racing for one handle, or one user
   * double-submitting the claim form.
   */
  private async insertProfile(
    userId: string,
    { display, normalized }: ParsedHandle,
  ): Promise<PublicProfile> {
    try {
      const stored = await this.profiles.insert({
        userId,
        handle: display,
        handleNormalized: normalized,
        dateCreated: this.host.now(),
      });
      return toPublicProfile(stored);
    } catch (error) {
      if (error instanceof UniqueViolation) {
        throw error.field === "userId"
          ? new ProfileExistsError()
          : new HandleTakenError();
      }
      throw error;
    }
  }

  /** The caller's first name in handle characters, or `null`. */
  private async firstNameBaseFor(userId: string): Promise<string | null> {
    const names = await this.host.getOwnNames(userId);
    return names ? firstNameBase(firstNameOf(names)) : null;
  }

  /**
   * The lowest-numbered form of the first name that nobody holds, looked up a
   * batch of numbers at a time.
   */
  private async lowestFreeFirstName(base: string): Promise<ParsedHandle> {
    for (
      let start = 1;
      start <= FIRST_NAME_MAX_NUMBER;
      start += FIRST_NAME_BATCH
    ) {
      const candidates: ParsedHandle[] = [];
      const end = Math.min(start + FIRST_NAME_BATCH, FIRST_NAME_MAX_NUMBER + 1);
      for (let n = start; n < end; n++) {
        const candidate = firstNameCandidate(base, n);
        if (candidate) {
          candidates.push(candidate);
        }
      }
      const taken = await this.profiles.findTakenHandles(
        candidates.map((candidate) => candidate.normalized),
      );
      const free = candidates.find(
        (candidate) => !taken.has(candidate.normalized),
      );
      if (free) {
        return free;
      }
    }
    throw new HandleTakenError();
  }

  /** A generated pseudonym that nobody holds at the moment of asking. */
  private async freePseudonym(): Promise<ParsedHandle> {
    for (let round = 0; round < PSEUDONYM_ROUNDS; round++) {
      const drawn = Array.from({ length: PSEUDONYM_BATCH }, () =>
        parseHandle(generatePseudonym(this.random)),
      );
      const taken = await this.profiles.findTakenHandles(
        drawn.map((candidate) => candidate.normalized),
      );
      const free = drawn.find((candidate) => !taken.has(candidate.normalized));
      if (free) {
        return free;
      }
    }
    throw new HandleTakenError();
  }
}

/**
 * Adapts a `ProfileRepository` into the `ProfileReader` other modules consume.
 *
 * Keeping these separate is what stops `content` reaching `insert`. The source
 * is named structurally rather than as `ProfileRepository` so a caller cannot
 * pass the write side in and have it survive the cast.
 */
export const asProfileReader = (source: {
  findManyByUserIds(
    userIds: readonly string[],
  ): Promise<readonly StoredProfile[]>;
  findByHandleNormalized(normalized: string): Promise<StoredProfile | null>;
}): ProfileReader => ({
  findManyByUserIds: async (userIds) => {
    if (userIds.length === 0) {
      return new Map();
    }
    const rows = await source.findManyByUserIds(userIds);
    return new Map(rows.map((row) => [row.userId, row]));
  },

  // Passed straight through: a single handle lookup has no batch to short
  // circuit and no shape to change.
  findByHandleNormalized: (normalized) =>
    source.findByHandleNormalized(normalized),
});
