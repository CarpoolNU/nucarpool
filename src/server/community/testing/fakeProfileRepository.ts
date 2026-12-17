import {
  UniqueViolation,
  type ProfileRepository,
  type ProfileSuspensions,
  type StoredProfile,
} from "../identity/ports";

/**
 * In-memory `ProfileRepository`, and the `ProfileSuspensions` over the same
 * rows.
 *
 * **It enforces both unique indexes.** A fake that accepted every insert would
 * let the service's whole concurrency story — "the index is the arbiter" — go
 * untested, and the tests would pass while production raced. These are the two
 * `@unique` declarations in `community.prisma`, reproduced.
 *
 * **Suspending is conditional here too**, as in `PrismaProfileSuspensions`, so
 * a second suspension of the same profile reports no change.
 *
 * `rows` is readable so `FakeReviewTransactions` can roll a suspension back.
 */
export class FakeProfileRepository
  implements ProfileRepository, ProfileSuspensions
{
  readonly rows: StoredProfile[] = [];
  private nextId = 1;

  async suspend(profileId: string, at: Date): Promise<boolean> {
    const row = this.rows.find((candidate) => candidate.id === profileId);
    if (!row || row.suspendedAt !== null) {
      return false;
    }
    row.suspendedAt = at;
    return true;
  }

  async lift(profileId: string): Promise<boolean> {
    const row = this.rows.find((candidate) => candidate.id === profileId);
    if (!row || row.suspendedAt === null) {
      return false;
    }
    row.suspendedAt = null;
    return true;
  }

  async findByUserId(userId: string): Promise<StoredProfile | null> {
    return this.rows.find((row) => row.userId === userId) ?? null;
  }

  async findByHandleNormalized(
    normalized: string,
  ): Promise<StoredProfile | null> {
    return this.rows.find((row) => row.handleNormalized === normalized) ?? null;
  }

  async findManyByUserIds(
    userIds: readonly string[],
  ): Promise<readonly StoredProfile[]> {
    return this.rows.filter((row) => userIds.includes(row.userId));
  }

  async findTakenHandles(
    normalized: readonly string[],
  ): Promise<ReadonlySet<string>> {
    return new Set(
      this.rows
        .map((row) => row.handleNormalized)
        .filter((held) => normalized.includes(held)),
    );
  }

  async insert(input: {
    userId: string;
    handle: string;
    handleNormalized: string;
    dateCreated: Date;
  }): Promise<StoredProfile> {
    if (this.rows.some((row) => row.userId === input.userId)) {
      throw new UniqueViolation("userId");
    }
    if (
      this.rows.some((row) => row.handleNormalized === input.handleNormalized)
    ) {
      throw new UniqueViolation("handleNormalized");
    }

    const stored: StoredProfile = {
      id: `profile-${this.nextId++}`,
      ...input,
      suspendedAt: null,
    };
    this.rows.push(stored);
    return stored;
  }
}
