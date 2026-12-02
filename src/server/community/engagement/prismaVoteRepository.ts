import {
  lockPostForUpdate,
  lockPostRowForUpdate,
  type CommentTxStore,
} from "../content/prismaContentRepositories";
import type { ViewerVoteReader } from "../content/ports";
import type { VoteRepository } from "./ports";

/**
 * The delegates a vote touches inside a transaction.
 *
 * It extends `CommentTxStore` to reuse {@link lockPostForUpdate} and
 * {@link lockPostRowForUpdate} — the parent lock is the same statement against
 * the same table, and writing it twice is how two copies drift apart.
 */
export type VoteTxStore = CommentTxStore & {
  communityPostVote: {
    create(args: { data: Record<string, unknown> }): Promise<unknown>;
    deleteMany(args: {
      where: { userId: string; postId: string };
    }): Promise<{ count: number }>;
  };
  communityPost: {
    update(args: {
      where: { id: string };
      data: Record<string, unknown>;
    }): Promise<unknown>;
  };
  /** The floored decrement in {@link PrismaVoteRepository.remove}; see there for why it is raw. */
  $executeRaw(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<number>;
};

export type VoteStore = VoteTxStore & {
  communityPost: {
    findUnique(args: {
      where: { id: string };
      select: { voteCount: true };
    }): Promise<{ voteCount: number } | null>;
  };
  communityPostVote: {
    findMany(args: {
      where: { userId: string; postId: { in: string[] } };
      select: { postId: true };
    }): Promise<Array<{ postId: string }>>;
  };
  $transaction<T>(run: (tx: VoteTxStore) => Promise<T>): Promise<T>;
};

/**
 * Prisma's unique-constraint error, narrowed to the one index that matters
 * here.
 *
 * Matching on the code alone is enough: `community_post_vote` has exactly one
 * unique index, `@@unique([userId, postId])`, so a P2002 on this insert can
 * mean nothing else.
 */
const isUniqueViolation = (error: unknown): boolean =>
  (error as { code?: unknown })?.code === "P2002";

export class PrismaVoteRepository implements VoteRepository, ViewerVoteReader {
  constructor(private readonly store: VoteStore) {}

  /**
   * Inserts a vote and increments `voteCount`, atomically.
   *
   * **It does not ask whether the user has already voted.** The insert goes
   * straight at the unique index and a duplicate-key error *is* the answer —
   * which is what makes a double-clicked vote button harmless under any
   * concurrency, where a prior read would let two requests both see no vote and
   * both insert (spec §6.3).
   *
   * The duplicate path increments nothing, so the counter follows the rows
   * rather than the requests.
   */
  async insert(input: {
    userId: string;
    postId: string;
    dateCreated: Date;
  }): Promise<"inserted" | "already-voted" | "no-post"> {
    return this.store.$transaction(async (tx) => {
      if (!(await lockPostForUpdate(tx, input.postId))) {
        return "no-post";
      }

      try {
        await tx.communityPostVote.create({ data: input });
      } catch (error) {
        if (isUniqueViolation(error)) {
          return "already-voted";
        }
        throw error;
      }

      await tx.communityPost.update({
        where: { id: input.postId },
        data: { voteCount: { increment: 1 } },
      });

      return "inserted";
    });
  }

  /**
   * Deletes a vote and decrements `voteCount`, atomically.
   *
   * **The affected-row count is the signal** (spec §9.2, point 3, the pattern
   * `admin.resolveReport` already uses): `deleteMany` reports how many rows it
   * removed, and anything other than exactly one means this user had no vote,
   * so nothing is decremented. Deciding from a prior read instead would let two
   * concurrent unvotes both decrement for one deleted row.
   *
   * **The decrement is floored in the `WHERE` of one raw `UPDATE`, not in
   * JavaScript and not in an `updateMany`.** The guard has to be a condition
   * MySQL evaluates against the row it is about to change; a check in
   * application code would be read-then-write and could race a concurrent
   * decrement to below zero. A counter the UI renders must never be able to go
   * negative (spec §9.2, point 4).
   *
   * `updateMany({ where: { voteCount: { gt: 0 } } })` looks like the same
   * thing and is not. Under `relationMode = "prisma"` it reads the matching
   * ids first and then updates by id alone (SCRUM-559, SCRUM-565), so the
   * guard is checked against a read taken before a concurrent decrement
   * committed. Measured against a real MySQL (SCRUM-771): a post whose drifted
   * count read 1 with three genuine removals racing ended at -2.
   * `engagement.db.test.ts` pins this, and the same shape is why
   * `PrismaBudgetRepository` uses `$executeRaw`.
   *
   * **It locks the post first, before touching the vote**, because
   * {@link insert} does. Taken the other way round — the vote's unique-key
   * entry, then the post for the decrement — one user's concurrent vote and
   * unvote each held the lock the other wanted, and InnoDB rolled one back
   * (SCRUM-776). With one order they queue instead.
   *
   * **The lock does not ask whether the post is alive**, unlike `insert`'s. A
   * post that dies between the service's visibility check and this lock still
   * has the vote withdrawn: removing one adds nothing to a dead post, so there
   * is no reason to refuse what the user asked for.
   *
   * **Raw column names**, because raw SQL bypasses `@map`.
   */
  async remove(input: {
    userId: string;
    postId: string;
  }): Promise<"removed" | "not-voted"> {
    return this.store.$transaction(async (tx) => {
      await lockPostRowForUpdate(tx, input.postId);

      const deleted = await tx.communityPostVote.deleteMany({
        where: { userId: input.userId, postId: input.postId },
      });

      if (deleted.count !== 1) {
        return "not-voted";
      }

      await tx.$executeRaw`
        UPDATE \`community_post\`
        SET \`vote_count\` = \`vote_count\` - 1
        WHERE \`id\` = ${input.postId}
          AND \`vote_count\` > 0
      `;

      return "removed";
    });
  }

  async countFor(postId: string): Promise<number> {
    const row = await this.store.communityPost.findUnique({
      where: { id: postId },
      select: { voteCount: true },
    });
    return row?.voteCount ?? 0;
  }

  /**
   * Which of these posts the viewer has voted on.
   *
   * **Selects only `postId`.** The caller needs set membership and nothing
   * else, and who voted for what is not information this module hands out.
   */
  async votedPostIds(
    userId: string,
    postIds: readonly string[],
  ): Promise<ReadonlySet<string>> {
    if (postIds.length === 0) {
      return new Set();
    }

    const rows = await this.store.communityPostVote.findMany({
      where: { userId, postId: { in: [...postIds] } },
      select: { postId: true },
    });

    return new Set(rows.map((row) => row.postId));
  }
}
