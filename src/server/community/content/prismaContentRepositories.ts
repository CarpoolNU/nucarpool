import { escapeLikeWildcards } from "./domain/searchTerm";
import type {
  CategoryRepository,
  CommentRepository,
  ListAuthoredPostsQuery,
  ListCommentsQuery,
  ListPostsQuery,
  PostRepository,
  StoredCategory,
  StoredComment,
  StoredPost,
} from "./ports";

/**
 * Narrow Prisma surfaces, declared structurally so this module typechecks
 * before `prisma generate` has seen `community.prisma`. Both the base client
 * and a transaction client satisfy them.
 */
export type CategoryStore = {
  communityCategory: {
    findUnique(args: {
      where: { slug: string };
    }): Promise<StoredCategory | null>;
    // Two reads, one method: the offer, which is ordered and filtered by
    // `isActive`, and the label lookup by id, which is neither (SCRUM-690).
    findMany(args: {
      where: { isActive: boolean } | { id: { in: string[] } };
      orderBy?: { sortOrder: "asc" };
    }): Promise<StoredCategory[]>;
  };
};

/**
 * The post delegate as seen from inside a transaction.
 *
 * Split out from {@link PostStore} for the reason {@link CommentTxStore} is: a
 * Prisma transaction client carries the delegates but **not** `$transaction`,
 * so one type covering both would claim a nested transaction is available when
 * it is not.
 *
 * **No `updateMany`, deliberately.** Every guarded write on a post is a raw
 * `UPDATE` — see {@link PrismaPostRepository.hide} — and leaving the delegate out is what
 * keeps a new one from quietly reintroducing the read-then-update-by-id shape.
 */
export type PostTxStore = {
  communityPost: {
    create(args: { data: Record<string, unknown> }): Promise<StoredPost>;
    findMany(args: Record<string, unknown>): Promise<StoredPost[]>;
    findFirst(args: Record<string, unknown>): Promise<StoredPost | null>;
  };
  /** The guarded writes; see {@link PrismaPostRepository.hide}. Resolves to the affected-row count. */
  $executeRaw(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<number>;
};

export type PostStore = PostTxStore & {
  $transaction<T>(run: (tx: PostTxStore) => Promise<T>): Promise<T>;
};

/**
 * The delegates a comment insert touches, as seen from inside a transaction.
 *
 * Declared apart from {@link CommentStore} because a Prisma transaction client
 * has the delegates and `$queryRawUnsafe` but **not** `$transaction` — so a
 * single type covering both would claim a nested transaction is available when
 * it is not.
 *
 * No `updateMany`, for the reason {@link PostTxStore} has none.
 */
export type CommentTxStore = {
  communityComment: {
    create(args: { data: Record<string, unknown> }): Promise<StoredComment>;
    findMany(args: Record<string, unknown>): Promise<StoredComment[]>;
    findFirst(args: Record<string, unknown>): Promise<StoredComment | null>;
  };
  communityPost: {
    update(args: {
      where: { id: string };
      data: Record<string, unknown>;
    }): Promise<unknown>;
  };
  /** The guarded writes; see {@link PrismaPostRepository.hide}. Resolves to the affected-row count. */
  $executeRaw(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<number>;
  /**
   * Raw SQL, for the `FOR UPDATE`, which Prisma cannot express.
   *
   * **"Unsafe" names the query string, not the values.** The `?` placeholders
   * are bound by the driver exactly as any other parameter, so this is not an
   * injection site; what is unchecked is that the SQL itself is valid, which is
   * the price of `FOR UPDATE` having no Prisma equivalent.
   */
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
};

export type CommentStore = CommentTxStore & {
  $transaction<T>(run: (tx: CommentTxStore) => Promise<T>): Promise<T>;
};

/**
 * Locks a post row and reports whether it is there **and alive**.
 *
 * **`FOR UPDATE`, and it is not pedantry.** `src/server/db/blocks.ts` documents
 * the reason this module copies: a plain `SELECT` inside an interactive
 * transaction answers from that transaction's REPEATABLE READ snapshot, so a
 * row another transaction commits afterwards stays invisible for the rest of
 * this one. `FOR UPDATE` forces a current read and holds a lock the competing
 * writer must queue behind — which is what closes the window in which a post
 * dies between "is it there" and "insert the child" (spec §6.2).
 *
 * **Alive means neither deleted nor hidden, and the check has to be here.**
 * Nothing in Community hard-deletes a post: an author's delete sets
 * `deleted_at` and a moderator's hide sets `hidden_at`, and both leave the row.
 * A lock that asked only whether the row exists would therefore always say yes,
 * and a reply whose visibility check passed just before the post died would
 * land on it anyway. Measured against a real MySQL (SCRUM-772): before these
 * two predicates, a comment held between the service's check and this lock was
 * inserted under a post that was already soft-deleted, or already hidden.
 * `content.db.test.ts` pins both. The block filter is not repeated, since
 * blocks are a per-viewer read concern and the service has applied it.
 *
 * Shared with `PrismaVoteRepository.insert`, which gets the same guarantee: a
 * vote cannot land on a post that died after its visibility check.
 *
 * **Raw column names, not Prisma field names**, because raw SQL bypasses
 * Prisma's `@map`ping entirely. `community_post`, not `communityPost`.
 */
export const lockPostForUpdate = async (
  tx: CommentTxStore,
  postId: string,
): Promise<boolean> => {
  const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(
    "SELECT `id` FROM `community_post` WHERE `id` = ? AND `deleted_at` IS NULL AND `hidden_at` IS NULL FOR UPDATE",
    postId,
  );
  return rows.length > 0;
};

/**
 * Locks a post row **whatever its state**, purely to fix lock order.
 *
 * {@link lockPostForUpdate} without the liveness predicates, for a write that
 * must queue behind the post's lock but has no reason to refuse a dead post.
 * Its one caller is `PrismaVoteRepository.remove` (SCRUM-776): `insert` locks
 * the post and then touches the vote's unique key, so `remove` has to take the
 * post first too, or the two take the same pair of locks in opposite orders
 * and deadlock. Withdrawing a vote adds nothing to a dead post, so an unvote
 * that loses the race against a delete or a hide still goes through.
 *
 * Nothing to report: an absent row locks nothing, and then there is no lock
 * to order against.
 */
export const lockPostRowForUpdate = async (
  tx: CommentTxStore,
  postId: string,
): Promise<void> => {
  await tx.$queryRawUnsafe(
    "SELECT `id` FROM `community_post` WHERE `id` = ? FOR UPDATE",
    postId,
  );
};

/**
 * The `title OR content` half of a search, as a fragment of a `where`.
 *
 * **It is nested under `AND` rather than returning a bare `OR`, and that is
 * load-bearing rather than tidy.** The keyset cursor in
 * {@link PrismaPostRepository.list} is itself a top-level `OR`, and the two are
 * merged into one object literal by spreading: a second `OR` key would replace
 * the first outright. Whichever lost would vanish silently — a dropped cursor
 * restarts the list from the top on every "Load more", and a dropped search
 * returns the whole feed as though it matched. Both are wrong in a way no type
 * catches, so the search goes somewhere the cursor is not.
 *
 * **`contains` with the wildcards escaped**, never the raw term: see
 * {@link escapeLikeWildcards} for what Prisma does and does not do with a `%`
 * inside a bound value.
 */
const searchFilter = (search: string | null): Record<string, unknown> => {
  if (search === null) {
    return {};
  }
  const term = escapeLikeWildcards(search);
  return {
    AND: [
      { OR: [{ title: { contains: term } }, { content: { contains: term } }] },
    ],
  };
};

/**
 * The one capability a guarded hide or restore needs.
 *
 * Both the base client and a transaction client carry `$executeRaw`, so the two
 * classes below run the same SQL either as an autocommit, inside the
 * repositories, or inside a moderator's review transaction (SCRUM-791). They
 * exist apart from the repositories because a repository built over a
 * transaction client would claim a `$transaction` that client does not have —
 * the reason {@link PostTxStore} is split from {@link PostStore}.
 */
export type VisibilityStore = {
  $executeRaw(
    query: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<number>;
};

/**
 * A post's guarded hide and restore, over any client.
 *
 * The SQL behind {@link PrismaPostRepository.hide} and
 * {@link PrismaPostRepository.unhide}, which delegate here and carry the
 * reasoning; it is not repeated.
 */
export class PrismaPostVisibility implements Pick<
  PostRepository,
  "hide" | "unhide"
> {
  constructor(private readonly store: VisibilityStore) {}

  async hide(postId: string, hiddenAt: Date): Promise<boolean> {
    const hidden = await this.store.$executeRaw`
      UPDATE \`community_post\`
      SET \`hidden_at\` = ${hiddenAt}
      WHERE \`id\` = ${postId}
        AND \`hidden_at\` IS NULL
    `;
    return hidden === 1;
  }

  async unhide(postId: string): Promise<boolean> {
    const restored = await this.store.$executeRaw`
      UPDATE \`community_post\`
      SET \`hidden_at\` = NULL
      WHERE \`id\` = ${postId}
        AND \`hidden_at\` IS NOT NULL
    `;
    return restored === 1;
  }
}

/**
 * A comment's guarded hide and restore, over any client. The SQL behind
 * {@link PrismaCommentRepository.hide} and {@link PrismaCommentRepository.unhide}.
 *
 * **Each is two statements, so run it inside a transaction.** The guarded write
 * on the comment comes first and decides whether anything happened; only if it
 * moved a row does the parent's `commentCount` move, because `commentCount`
 * counts the comments a reader can see — neither deleted nor hidden
 * (SCRUM-806). A moderator's review and the auto-hide already run this inside
 * their own transaction; the repository opens one for its own callers.
 *
 * The counter write has the shape `softDeleteByAuthor`'s has, and for its
 * reasons: **relative**, so a concurrent reply's increment is not lost
 * (§9.2.2), and the decrement **floored** at zero (§9.2.4). It is a join from
 * the comment rather than a read of `post_id` first, so the comment's
 * `deleted_at` is read under the lock the first statement just took: **a
 * deleted comment is already out of the count**, and hiding or restoring one
 * must not move it a second time. MySQL resolves both sides by primary key, so
 * the write locks the one post row and no other.
 */
export class PrismaCommentVisibility implements Pick<
  CommentRepository,
  "hide" | "unhide"
> {
  constructor(private readonly store: VisibilityStore) {}

  async hide(commentId: string, hiddenAt: Date): Promise<boolean> {
    const hidden = await this.store.$executeRaw`
      UPDATE \`community_comment\`
      SET \`hidden_at\` = ${hiddenAt}
      WHERE \`id\` = ${commentId}
        AND \`hidden_at\` IS NULL
    `;
    if (hidden !== 1) {
      return false;
    }

    await this.store.$executeRaw`
      UPDATE \`community_post\` AS p
      JOIN \`community_comment\` AS c ON c.\`post_id\` = p.\`id\`
      SET p.\`comment_count\` = p.\`comment_count\` - 1
      WHERE c.\`id\` = ${commentId}
        AND c.\`deleted_at\` IS NULL
        AND p.\`comment_count\` > 0
    `;
    return true;
  }

  async unhide(commentId: string): Promise<boolean> {
    const restored = await this.store.$executeRaw`
      UPDATE \`community_comment\`
      SET \`hidden_at\` = NULL
      WHERE \`id\` = ${commentId}
        AND \`hidden_at\` IS NOT NULL
    `;
    if (restored !== 1) {
      return false;
    }

    await this.store.$executeRaw`
      UPDATE \`community_post\` AS p
      JOIN \`community_comment\` AS c ON c.\`post_id\` = p.\`id\`
      SET p.\`comment_count\` = p.\`comment_count\` + 1
      WHERE c.\`id\` = ${commentId}
        AND c.\`deleted_at\` IS NULL
    `;
    return true;
  }
}

export class PrismaCategoryRepository implements CategoryRepository {
  constructor(private readonly store: CategoryStore) {}

  async findBySlug(slug: string): Promise<StoredCategory | null> {
    return this.store.communityCategory.findUnique({ where: { slug } });
  }

  async findManyByIds(
    ids: readonly string[],
  ): Promise<readonly StoredCategory[]> {
    // No `isActive` predicate: a post outlives its category's retirement and
    // still needs the label (SCRUM-690). The primary key serves this.
    return this.store.communityCategory.findMany({
      where: { id: { in: [...ids] } },
    });
  }

  async listActive(): Promise<readonly StoredCategory[]> {
    return this.store.communityCategory.findMany({
      where: { isActive: true },
      orderBy: { sortOrder: "asc" },
    });
  }
}

export class PrismaPostRepository implements PostRepository {
  constructor(private readonly store: PostStore) {}

  async insert(input: {
    authorId: string;
    categoryId: string;
    title: string;
    content: string;
    dateCreated: Date;
  }): Promise<StoredPost> {
    return this.store.communityPost.create({ data: input });
  }

  /**
   * The author's recent post bodies, for the duplicate-content guard.
   *
   * **`dateCreated` is a range on the second column of
   * `@@index([authorId, dateCreated, id])`**, so MySQL seeks to this author's
   * last hour and reads nothing older. `content.db.test.ts` checks the plan.
   * `hiddenAt` is not in the predicate, on purpose (see the port).
   */
  async recentContentByAuthor(query: {
    authorId: string;
    since: Date;
  }): Promise<readonly string[]> {
    const rows = await this.store.communityPost.findMany({
      where: {
        authorId: query.authorId,
        dateCreated: { gt: query.since },
        deletedAt: null,
      },
    });
    return rows.map((row) => row.content);
  }

  /**
   * One post, filtered exactly as the feed filters.
   *
   * **The same three predicates as `list`, plus the id.** That is the point:
   * a post absent from the feed must also be absent here, or the detail route
   * becomes a way to read what the feed declined to show — including a post by
   * someone the caller has a block with.
   *
   * `findFirst` rather than `findUnique`, because the filter is more than the
   * primary key and `findUnique` accepts only unique fields.
   */
  async findVisibleById(
    postId: string,
    excludeAuthorIds: readonly string[],
  ): Promise<StoredPost | null> {
    return this.store.communityPost.findFirst({
      where: {
        id: postId,
        deletedAt: null,
        hiddenAt: null,
        ...(excludeAuthorIds.length > 0
          ? { authorId: { notIn: [...excludeAuthorIds] } }
          : {}),
      },
    });
  }

  /**
   * One post for the moderator view (SCRUM-819): only the author's own delete
   * removes it. See the port for why `hiddenAt` and the block filter are not
   * in the predicate, and for why no student-tier read reaches this.
   */
  async findForModeratorById(postId: string): Promise<StoredPost | null> {
    return this.store.communityPost.findFirst({
      where: { id: postId, deletedAt: null },
    });
  }

  /**
   * The same filter as {@link findVisibleById}, over a set of ids.
   *
   * **One query for a page of saves, not one per row.** The saved list holds
   * post ids and needs the posts; asking row by row would make a twenty-row
   * page twenty round trips, each with the same three predicates.
   *
   * No ordering is imposed. `IN` has no meaningful order of its own and the
   * caller's order — on the saved list, when each post was saved — is not a
   * column on this table, so the caller re-imposes it.
   */
  async findVisibleByIds(
    postIds: readonly string[],
    excludeAuthorIds: readonly string[],
  ): Promise<readonly StoredPost[]> {
    if (postIds.length === 0) {
      return [];
    }

    return this.store.communityPost.findMany({
      where: {
        id: { in: [...postIds] },
        deletedAt: null,
        hiddenAt: null,
        ...(excludeAuthorIds.length > 0
          ? { authorId: { notIn: [...excludeAuthorIds] } }
          : {}),
      },
    });
  }

  /**
   * The feed query, in either order.
   *
   * **Keyset, not offset.** The `OR` below is the tuple comparison
   * `(key, id) < (cursor.key, cursor.id)` written the way Prisma can express
   * it, where `key` is `dateCreated` on New and `voteCount` on Top. Each
   * order has two index tuples in `community.prisma`, one per shape of the
   * query: `@@index([categoryId, dateCreated, id])` and
   * `@@index([categoryId, voteCount, id])` when a category is chosen, and
   * `@@index([dateCreated, id])` and `@@index([voteCount, id])` for "All",
   * which has no `categoryId` to lead with (SCRUM-788). Either way MySQL
   * walks the index backwards and stops at `take`, with no filesort.
   *
   * The trailing `id` in both the filter and the ordering is load-bearing.
   * On New it covers posts created in the same millisecond; on Top it covers
   * the ordinary case, since most posts share a small vote count and without
   * it the feed would re-permute between pages.
   *
   * **The Top ordering is over a column that moves.** A post whose count
   * changes mid-page can be served twice or skipped; see `PostService.list`
   * for why that is accepted rather than fixed here.
   *
   * `hiddenAt` and `deletedAt` are both excluded here, which is why a
   * moderator-hidden post and an author-deleted post are indistinguishable to
   * a reader — as is a post excluded by `excludeAuthorIds`, the block filter.
   *
   * **A search term narrows this query rather than getting one of its own.**
   * Everything the feed hides, a search must hide too — hidden, deleted and
   * blocked-author rows alike — and the cheapest way to guarantee that is for
   * there to be one `WHERE` clause rather than two that have to be kept in
   * step. The cost is that the search inherits an ordering no index can serve
   * once the `LIKE` is present; see {@link ListPostsQuery.search}.
   */
  async list(query: ListPostsQuery): Promise<readonly StoredPost[]> {
    const after = query.after;
    const top = query.sort === "top";

    return this.store.communityPost.findMany({
      where: {
        deletedAt: null,
        hiddenAt: null,
        ...(query.categoryId ? { categoryId: query.categoryId } : {}),
        ...searchFilter(query.search),
        ...(query.excludeAuthorIds.length > 0
          ? { authorId: { notIn: [...query.excludeAuthorIds] } }
          : {}),
        ...(after
          ? after.sort === "top"
            ? {
                OR: [
                  { voteCount: { lt: after.voteCount } },
                  { voteCount: after.voteCount, id: { lt: after.id } },
                ],
              }
            : {
                OR: [
                  { dateCreated: { lt: after.dateCreated } },
                  { dateCreated: after.dateCreated, id: { lt: after.id } },
                ],
              }
          : {}),
      },
      orderBy: top
        ? [{ voteCount: "desc" }, { id: "desc" }]
        : [{ dateCreated: "desc" }, { id: "desc" }],
      take: query.limit,
    });
  }

  /**
   * The profile list: one author's posts, newest first.
   *
   * **Served by `@@index([authorId, dateCreated, id])`**, which
   * `community.prisma` declares for this query and nothing else. The
   * single-column `@@index([authorId])` it replaced was there to satisfy
   * Prisma's emulated referential integrity under `relationMode = "prisma"`;
   * it would have narrowed to the author and then filesorted every one of
   * their posts on every page — degrading exactly for the prolific authors a
   * profile page exists to surface. `authorId` is still the leftmost column,
   * so the referential-integrity use is unaffected.
   *
   * The `OR` is the same tuple comparison the feed uses, and the trailing `id`
   * is load-bearing for the same reason: two posts written in one millisecond
   * would otherwise sort unstably across a page boundary.
   */
  async listByAuthor(
    query: ListAuthoredPostsQuery,
  ): Promise<readonly StoredPost[]> {
    const after = query.after;

    return this.store.communityPost.findMany({
      where: {
        authorId: query.authorId,
        deletedAt: null,
        hiddenAt: null,
        ...(after
          ? {
              OR: [
                { dateCreated: { lt: after.dateCreated } },
                { dateCreated: after.dateCreated, id: { lt: after.id } },
              ],
            }
          : {}),
      },
      orderBy: [{ dateCreated: "desc" }, { id: "desc" }],
      take: query.limit,
    });
  }

  /**
   * Hides a post, once.
   *
   * **The `hidden_at IS NULL` in the `WHERE` is load-bearing.** It is what
   * makes a second hide match no row, so the first hide's timestamp survives —
   * and that is the timestamp an audit refers back to. Dropping it would let
   * every later hide overwrite the moment of the original decision.
   *
   * It is also the whole guard. There is no read before this write: a prior
   * `SELECT` would say "not yet hidden" about a row another request hides
   * before this one lands, whereas the predicate is evaluated by the same
   * statement that writes.
   *
   * **One raw `UPDATE`, never `updateMany`, and the same holds for every
   * guarded write in this module.** A guarded write is one whose `WHERE`
   * carries the decision and whose affected-row count is the answer, which is
   * only true if MySQL evaluates the guard against the row it is changing,
   * under that row's lock. Under `relationMode = "prisma"`, `updateMany` reads
   * the matching ids first and then updates by id alone (SCRUM-559,
   * SCRUM-565), so its guard is checked against a read taken before a
   * concurrent writer committed and its count is ids read, not rows changed.
   * Measured against a real MySQL (SCRUM-777): with one hide applied and
   * uncommitted, a second hide read the post as visible and sent
   * `UPDATE … WHERE id IN (…) AND 1=1` — the guard gone — which waited for the
   * first, then overwrote its timestamp and reported success. An author's edit
   * landed on the hidden post the same way, an author's delete wrote
   * `deleted_at` over it, and a second restore claimed a change it did not
   * make. In a raw `UPDATE` the guard is part of the locking read: the
   * statement queues behind the competitor, re-reads the committed row once
   * the lock is granted, and matches nothing. `content.db.test.ts` forces each
   * of those races; `PrismaVoteRepository.remove` and `PrismaBudgetRepository`
   * make the same move for their counters.
   *
   * **Raw column names**, because raw SQL bypasses `@map`.
   *
   * **Sets a column; deletes nothing.** The row stays, which is what makes a
   * bad call reversible.
   */
  async hide(postId: string, hiddenAt: Date): Promise<boolean> {
    return new PrismaPostVisibility(this.store).hide(postId, hiddenAt);
  }

  /**
   * Restores a post, once.
   *
   * **The `hidden_at IS NOT NULL` in the `WHERE` is the mirror of `hide`'s
   * `hidden_at IS NULL`, and load-bearing for the same reason.** It makes a
   * second restore match no row, so the operation is idempotent and an
   * affected-row count of one means a row actually moved from hidden to
   * visible. Without it an update of a visible row would still report a match
   * and the caller would be told it restored something it did not.
   *
   * As with `hide`, the predicate is the whole guard and no read precedes the
   * write — and it is a raw `UPDATE` for the reason {@link hide} gives.
   * `ModerationService` does read report counts before calling this, but that
   * read decides *policy* — was the hide automatic — and not concurrency; what
   * keeps two racing restores from both claiming the row is this `WHERE`.
   */
  async unhide(postId: string): Promise<boolean> {
    return new PrismaPostVisibility(this.store).unhide(postId);
  }

  /**
   * Rewrites an author's own title and body, and reads back what it wrote.
   *
   * **The `WHERE` carries the whole permission** — `author_id`, `hidden_at IS
   * NULL` and `deleted_at IS NULL` — so the statement that writes is the
   * statement that decides. It is a raw `UPDATE` for the reason {@link hide}
   * gives: as an `updateMany`, an edit queued behind a moderator's hide passed
   * a guard read before the hide committed, then rewrote the hidden post and
   * returned it as a successful edit (SCRUM-777).
   *
   * **Update and read-back are one transaction**, following
   * `PrismaCommentRepository.insert`. Without it a moderator's hide committing
   * between the two would make the read-back — which filters hidden rows, as
   * every read here does — return `null` for an edit that had already landed,
   * and the author would be told the edit failed when it had not. Inside one
   * transaction the two statements agree: either the `WHERE` matched and the
   * row is returned as written, or it did not and the caller gets `null`.
   *
   * **`dateCreated` is not in `data`**, which is what keeps an edit from
   * bumping a post up the New feed (spec §8).
   */
  async editByAuthor(input: {
    postId: string;
    authorId: string;
    title: string;
    content: string;
    editedAt: Date;
  }): Promise<StoredPost | null> {
    return this.store.$transaction(async (tx) => {
      const edited = await tx.$executeRaw`
        UPDATE \`community_post\`
        SET \`title\` = ${input.title},
            \`content\` = ${input.content},
            \`edited_at\` = ${input.editedAt}
        WHERE \`id\` = ${input.postId}
          AND \`author_id\` = ${input.authorId}
          AND \`hidden_at\` IS NULL
          AND \`deleted_at\` IS NULL
      `;

      if (edited !== 1) {
        return null;
      }

      return tx.communityPost.findFirst({ where: { id: input.postId } });
    });
  }

  /**
   * Sets `deletedAt` on an author's own live post.
   *
   * One guarded statement, no read and no transaction: there is nothing to read
   * back and no second row to keep in step, so the affected-row count is the
   * whole answer. `deleted_at IS NULL` in the `WHERE` makes a second delete
   * match nothing, and `hidden_at IS NULL` keeps an author from writing their
   * own deletion over a moderator's record of what happened here (spec §8). It
   * is a raw `UPDATE` for the reason {@link hide} gives: as an `updateMany`, a
   * delete queued behind a hide wrote `deleted_at` over it (SCRUM-777).
   */
  async softDeleteByAuthor(input: {
    postId: string;
    authorId: string;
    deletedAt: Date;
  }): Promise<boolean> {
    const deleted = await this.store.$executeRaw`
      UPDATE \`community_post\`
      SET \`deleted_at\` = ${input.deletedAt}
      WHERE \`id\` = ${input.postId}
        AND \`author_id\` = ${input.authorId}
        AND \`hidden_at\` IS NULL
        AND \`deleted_at\` IS NULL
    `;
    return deleted === 1;
  }
}

export class PrismaCommentRepository implements CommentRepository {
  constructor(private readonly store: CommentStore) {}

  /**
   * Inserts a comment and moves `commentCount`, atomically.
   *
   * Three things happen in one transaction, and all three have to:
   *
   *   1. The parent is locked and confirmed present, so the insert cannot
   *      orphan itself against a concurrent hard delete (spec §6.2).
   *   2. The comment is inserted.
   *   3. `commentCount` is incremented **relatively** — `SET comment_count =
   *      comment_count + 1`, never a read-modify-write, which would lose a
   *      concurrent increment (spec §9.2).
   *
   * A counter written in a later transaction could commit without the row that
   * justifies it, which is precisely the drift the counter design forbids.
   */
  async insert(input: {
    postId: string;
    authorId: string;
    content: string;
    dateCreated: Date;
  }): Promise<StoredComment | null> {
    return this.store.$transaction(async (tx) => {
      if (!(await lockPostForUpdate(tx, input.postId))) {
        return null;
      }

      const comment = await tx.communityComment.create({ data: input });

      await tx.communityPost.update({
        where: { id: input.postId },
        data: { commentCount: { increment: 1 } },
      });

      return comment;
    });
  }

  /**
   * The author's recent replies on one post, for the duplicate-content guard.
   *
   * **A range on `@@index([postId, dateCreated, id])`**, with `authorId`
   * filtered from the rows in it. The single-column `@@index([authorId])`
   * would instead read every comment the author has ever written.
   * `content.db.test.ts` checks the plan.
   */
  async recentContentByAuthorOnPost(query: {
    postId: string;
    authorId: string;
    since: Date;
  }): Promise<readonly string[]> {
    const rows = await this.store.communityComment.findMany({
      where: {
        postId: query.postId,
        dateCreated: { gt: query.since },
        authorId: query.authorId,
        deletedAt: null,
      },
    });
    return rows.map((row) => row.content);
  }

  /**
   * One page of a thread.
   *
   * **Oldest first**, which is the one way this differs from the feed: a
   * conversation reads top to bottom, so the keyset comparison is `>` rather
   * than `<` and the ordering is ascending. The `id` tiebreak is load-bearing
   * in exactly the same way, and is served by
   * `@@index([postId, dateCreated, id])`.
   */
  async list(query: ListCommentsQuery): Promise<readonly StoredComment[]> {
    return this.page(query, {
      hiddenAt: null,
      ...(query.excludeAuthorIds.length > 0
        ? { authorId: { notIn: [...query.excludeAuthorIds] } }
        : {}),
    });
  }

  /**
   * One page of a thread for the moderator view (SCRUM-819): hidden replies
   * in, author-deleted ones out, no block filter. The keyset and ordering are
   * {@link list}'s, through the same helper, so the two cannot drift apart in
   * how they page — only in which rows they admit. See the port.
   */
  async listForModerator(
    query: Omit<ListCommentsQuery, "excludeAuthorIds">,
  ): Promise<readonly StoredComment[]> {
    return this.page(query, {});
  }

  /**
   * One keyset page of a thread: `deletedAt IS NULL` always, plus whatever
   * `visibility` adds. The caller decides which rows are admitted; this
   * decides how they page.
   */
  private async page(
    query: Omit<ListCommentsQuery, "excludeAuthorIds">,
    visibility: Record<string, unknown>,
  ): Promise<readonly StoredComment[]> {
    const after = query.after;

    return this.store.communityComment.findMany({
      where: {
        ...visibility,
        postId: query.postId,
        deletedAt: null,
        ...(after
          ? {
              OR: [
                { dateCreated: { gt: after.dateCreated } },
                { dateCreated: after.dateCreated, id: { gt: after.id } },
              ],
            }
          : {}),
      },
      orderBy: [{ dateCreated: "asc" }, { id: "asc" }],
      take: query.limit,
    });
  }

  /**
   * One comment, filtered as a thread filters its rows.
   *
   * **The same three predicates as {@link list} and as
   * {@link PrismaPostRepository.findVisibleById}, plus the id.** A comment
   * hidden, deleted or by a block counterpart must be absent here as it is from
   * the thread, or this becomes a way to read what the thread declined to show.
   * `findFirst` rather than `findUnique`, because the filter is more than the
   * primary key.
   *
   * **The thread's fourth gate is not here.** `CommentService.list` reads the
   * parent post first, so a comment under a hidden or deleted post is absent
   * from the thread but still returns from this. That is acceptable: the block
   * filter is on the comment's own author, so the §7.2 probe stays closed, and
   * the one bit that differs — that the id still exists under a post the caller
   * can no longer read — tells the reporter nothing about the parent. A report
   * on such a comment is still evidence worth keeping.
   */
  async findVisibleById(
    commentId: string,
    excludeAuthorIds: readonly string[],
  ): Promise<StoredComment | null> {
    return this.store.communityComment.findFirst({
      where: {
        id: commentId,
        deletedAt: null,
        hiddenAt: null,
        ...(excludeAuthorIds.length > 0
          ? { authorId: { notIn: [...excludeAuthorIds] } }
          : {}),
      },
    });
  }

  /**
   * One `IN` over the primary key, so a queue page costs one read however many
   * replies it holds. `select` narrows the row to the two columns the map
   * needs, as `PrismaReportRepository.countsFor` does.
   */
  async findPostIds(
    commentIds: readonly string[],
  ): Promise<ReadonlyMap<string, string>> {
    if (commentIds.length === 0) return new Map();
    const rows = await this.store.communityComment.findMany({
      where: { id: { in: [...new Set(commentIds)] } },
      select: { id: true, postId: true },
    });
    return new Map(rows.map((row) => [row.id, row.postId]));
  }

  /**
   * Hides a comment, once. See {@link PrismaPostRepository.hide}.
   *
   * **The `hidden_at IS NULL` in the `WHERE` is load-bearing**: it makes a
   * second hide match no row, so the first hide's timestamp — the one an audit
   * refers back to — is never overwritten, and it does so in the same statement
   * that writes rather than in a read that could be stale. A raw `UPDATE`, for
   * the reason the post's `hide` gives. The row is kept.
   *
   * It lowers the parent's `commentCount` in the same transaction
   * (SCRUM-806); see {@link PrismaCommentVisibility}.
   */
  async hide(commentId: string, hiddenAt: Date): Promise<boolean> {
    return this.store.$transaction((tx) =>
      new PrismaCommentVisibility(tx).hide(commentId, hiddenAt),
    );
  }

  /**
   * Restores a comment, once. See {@link PrismaPostRepository.unhide}.
   *
   * **The `hidden_at IS NOT NULL` in the `WHERE` is load-bearing**: it is the
   * mirror of `hide`'s predicate, so a restore of a visible comment matches no
   * row and reports `false` instead of claiming a change it did not make. It
   * raises the parent's `commentCount` in the same transaction.
   */
  async unhide(commentId: string): Promise<boolean> {
    return this.store.$transaction((tx) =>
      new PrismaCommentVisibility(tx).unhide(commentId),
    );
  }

  /**
   * Rewrites an author's own comment body, and reads back what it wrote.
   *
   * The same shape as `PrismaPostRepository.editByAuthor` and for the same
   * reasons: the whole permission is in the `WHERE` of one raw `UPDATE`, and
   * the update and the read-back share a transaction so a hide landing between
   * them cannot report a successful edit as a failure.
   */
  async editByAuthor(input: {
    commentId: string;
    authorId: string;
    content: string;
    editedAt: Date;
  }): Promise<StoredComment | null> {
    return this.store.$transaction(async (tx) => {
      const edited = await tx.$executeRaw`
        UPDATE \`community_comment\`
        SET \`content\` = ${input.content},
            \`edited_at\` = ${input.editedAt}
        WHERE \`id\` = ${input.commentId}
          AND \`author_id\` = ${input.authorId}
          AND \`hidden_at\` IS NULL
          AND \`deleted_at\` IS NULL
      `;

      if (edited !== 1) {
        return null;
      }

      return tx.communityComment.findFirst({ where: { id: input.commentId } });
    });
  }

  /**
   * Soft-deletes an author's own comment and decrements the parent's
   * `commentCount`, atomically.
   *
   * Three statements in one transaction, in this order, and the order matters:
   *
   *   1. The **guarded update** on the comment. Its `WHERE` carries the author
   *      and both flags, so this statement alone decides whether anything
   *      happens. A second delete matches nothing and the transaction returns
   *      `false` having written nothing — which is what keeps a retry from
   *      walking the counter down (spec §9.2.3).
   *   2. The parent's id, read **without** the visibility filter every other
   *      read here applies. The row was just soft-deleted, so a filtered read
   *      would not find it and the counter would never move.
   *   3. The **relative, floored** decrement — `SET comment_count =
   *      comment_count - 1` guarded by `comment_count > 0`. Relative because a
   *      read-modify-write would lose a concurrent reply's increment (§9.2.2);
   *      floored because drift from a purge or a manual edit must never render
   *      as a negative count (§9.2.4). A floor that refuses is correct here:
   *      the comment is deleted either way, and the counter was already wrong.
   *
   * **Both guarded writes are one raw `UPDATE` each, not `updateMany`.** Under
   * `relationMode = "prisma"`, `updateMany` reads the matching ids first and
   * then updates by id alone (SCRUM-559, SCRUM-565), so its guard is checked
   * against a read taken before a concurrent writer committed, and its count is
   * ids read rather than rows changed. Measured against a real MySQL
   * (SCRUM-772): eight concurrent deletes of one comment all reported success
   * and all decremented, and a count that had drifted to 1 with three genuine
   * deletes racing ended at -2. With the guard in a raw `WHERE`, MySQL
   * evaluates it against the row it is changing, under that row's lock, and
   * the affected-row count is the real answer. `content.db.test.ts` pins both;
   * `PrismaVoteRepository.remove` made the same move for `vote_count`.
   *
   * `author_id` is in the first `WHERE` for the reason it is in
   * {@link editByAuthor}'s: the statement that writes is the one that decides
   * who may. **Raw column names**, because raw SQL bypasses `@map`.
   *
   * The counter moves in the same transaction as the row that justifies it
   * (§9.2.1, §9.2.5), which is the invariant `insert` holds on the way up.
   */
  async softDeleteByAuthor(input: {
    commentId: string;
    authorId: string;
    deletedAt: Date;
  }): Promise<boolean> {
    return this.store.$transaction(async (tx) => {
      const deleted = await tx.$executeRaw`
        UPDATE \`community_comment\`
        SET \`deleted_at\` = ${input.deletedAt}
        WHERE \`id\` = ${input.commentId}
          AND \`author_id\` = ${input.authorId}
          AND \`hidden_at\` IS NULL
          AND \`deleted_at\` IS NULL
      `;

      if (deleted !== 1) {
        return false;
      }

      const comment = await tx.communityComment.findFirst({
        where: { id: input.commentId },
      });

      if (comment) {
        await tx.$executeRaw`
          UPDATE \`community_post\`
          SET \`comment_count\` = \`comment_count\` - 1
          WHERE \`id\` = ${comment.postId}
            AND \`comment_count\` > 0
        `;
      }

      return true;
    });
  }
}
