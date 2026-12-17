import {
  UniqueViolation,
  type ProfileRepository,
  type ProfileSuspensions,
  type StoredProfile,
} from "./ports";

/**
 * The Prisma surface this repository touches.
 *
 * **Narrow on purpose**, following `BlockReader` in `src/server/db/blocks.ts`
 * and `EmailBudgetStore` in `emailBudget.ts`. Two reasons: a test fake only has
 * to supply these three methods, and both the base client and a transaction
 * client satisfy it structurally — so this code works inside a `$transaction`
 * unchanged.
 *
 * It is declared structurally rather than as `PrismaClient["communityProfile"]`
 * so the module typechecks before `prisma generate` has ever seen
 * `community.prisma`.
 */
export type ProfileStore = {
  communityProfile: {
    findUnique(args: {
      where: { userId: string } | { handleNormalized: string };
    }): Promise<StoredProfile | null>;
    findMany(args: {
      where:
        { userId: { in: string[] } } | { handleNormalized: { in: string[] } };
    }): Promise<StoredProfile[]>;
    create(args: {
      data: {
        userId: string;
        handle: string;
        handleNormalized: string;
        dateCreated: Date;
      };
    }): Promise<StoredProfile>;
  };
};

/**
 * The Prisma surface {@link PrismaProfileSuspensions} touches: one raw,
 * conditional `UPDATE`.
 *
 * **Separate from `ProfileStore`**, so the repository's fakes are not asked
 * for a write they never make. A moderator's suspension runs inside the
 * review transaction, whose client satisfies this structurally.
 */
export type ProfileSuspensionStore = {
  /** Resolves to the affected-row count. */
  $executeRaw(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<number>;
};

/**
 * Prisma's unique-constraint error.
 *
 * `meta.target` names the index that refused. On MySQL it arrives as the
 * column list or the index name, so this matches on substrings of the mapped
 * column names rather than on Prisma's field names.
 */
const uniqueViolationField = (
  error: unknown,
): "handleNormalized" | "userId" | null => {
  const code = (error as { code?: unknown })?.code;
  if (code !== "P2002") {
    return null;
  }

  const target = (error as { meta?: { target?: unknown } })?.meta?.target;
  const described = Array.isArray(target)
    ? target.join(",")
    : String(target ?? "");

  if (
    described.includes("handle_normalized") ||
    described.includes("handleNormalized")
  ) {
    return "handleNormalized";
  }
  if (described.includes("user_id") || described.includes("userId")) {
    return "userId";
  }

  // P2002 with an unrecognised target. Defaulting to the handle is the safer
  // guess — it produces a refusal the user can act on — but the caller is
  // still told it was a uniqueness failure rather than an unexplained fault.
  return "handleNormalized";
};

export class PrismaProfileRepository implements ProfileRepository {
  constructor(private readonly store: ProfileStore) {}

  async findByUserId(userId: string): Promise<StoredProfile | null> {
    return this.store.communityProfile.findUnique({ where: { userId } });
  }

  /**
   * One profile by its normalized handle.
   *
   * `findUnique`, because `handle_normalized` carries a unique index — the
   * same index that decides a concurrent claim. Looking up on the display
   * column instead would lean on MySQL's case-insensitive collation, which is
   * the implicit guarantee `domain/handle.ts` exists to replace.
   */
  async findByHandleNormalized(
    normalized: string,
  ): Promise<StoredProfile | null> {
    return this.store.communityProfile.findUnique({
      where: { handleNormalized: normalized },
    });
  }

  async findManyByUserIds(
    userIds: readonly string[],
  ): Promise<StoredProfile[]> {
    if (userIds.length === 0) {
      return [];
    }
    return this.store.communityProfile.findMany({
      where: { userId: { in: [...userIds] } },
    });
  }

  /**
   * One `IN` on the unique `handle_normalized` index, so the cost is the
   * length of the list, not the size of the table.
   */
  async findTakenHandles(
    normalized: readonly string[],
  ): Promise<ReadonlySet<string>> {
    if (normalized.length === 0) {
      return new Set();
    }
    const rows = await this.store.communityProfile.findMany({
      where: { handleNormalized: { in: [...normalized] } },
    });
    return new Set(rows.map((row) => row.handleNormalized));
  }

  /**
   * Inserts without reading first.
   *
   * **There is deliberately no "is this handle free?" check.** Reading then
   * inserting leaves a window in which two sessions both read free and both
   * insert, and the loser gets an unhandled database fault rather than a
   * refusal it can render. The unique index is the only arbiter either session
   * consults, so going straight at it is correct under any concurrency.
   */
  async insert(input: {
    userId: string;
    handle: string;
    handleNormalized: string;
    dateCreated: Date;
  }): Promise<StoredProfile> {
    // `suspendedAt` is left to its column default, `NULL`: a new profile is
    // never suspended.
    try {
      return await this.store.communityProfile.create({ data: input });
    } catch (error) {
      const field = uniqueViolationField(error);
      if (field) {
        throw new UniqueViolation(field);
      }
      throw error;
    }
  }
}

/**
 * Suspending and lifting, for a moderator (SCRUM-786).
 *
 * **One raw `UPDATE` each, never `updateMany`**, for the reason
 * `PrismaReportRepository.resolve` gives. Under `relationMode = "prisma"`,
 * `updateMany` reads the matching ids and then updates by id alone, so its
 * `suspendedAt: null` would be checked against a read taken before a racing
 * moderator committed, and both would report a change. Here MySQL evaluates
 * the predicate against the row it is changing.
 *
 * **The guard is in the `WHERE`, and has to be.** The driver reports matched
 * rows rather than changed ones, so a guard anywhere else would make every
 * caller see `1`.
 *
 * Raw column names, because raw SQL bypasses `@map`. `community_profile` has
 * no `@updatedAt` column to write by hand.
 */
export class PrismaProfileSuspensions implements ProfileSuspensions {
  constructor(private readonly store: ProfileSuspensionStore) {}

  async suspend(profileId: string, at: Date): Promise<boolean> {
    const moved = await this.store.$executeRaw`
      UPDATE \`community_profile\`
      SET \`suspended_at\` = ${at}
      WHERE \`id\` = ${profileId}
        AND \`suspended_at\` IS NULL
    `;
    return moved === 1;
  }

  async lift(profileId: string): Promise<boolean> {
    const moved = await this.store.$executeRaw`
      UPDATE \`community_profile\`
      SET \`suspended_at\` = NULL
      WHERE \`id\` = ${profileId}
        AND \`suspended_at\` IS NOT NULL
    `;
    return moved === 1;
  }
}
