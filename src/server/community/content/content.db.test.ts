import type {
  CommunityComment,
  CommunityPost,
  CommunityProfile,
  PrismaClient,
  User,
} from "@prisma/client";
import { integrationPrisma } from "../../../testing/integrationDatabase";
import { communityServicesFor } from "../../communityHost";
import type { Member } from "../actor";
import {
  ContentUnavailableError,
  DuplicateContentError,
  NotAuthorError,
} from "../shared/errors";
import type { PublicComment } from "./public";
import { seedCategory, seedMember, seedPost } from "../testing/dbFixtures";
import { heldWriteRace, latch, sleep, valueOf } from "../testing/heldWriteRace";
import {
  PrismaCommentRepository,
  PrismaCommentVisibility,
  PrismaPostRepository,
  type CommentStore,
  type PostStore,
} from "./prismaContentRepositories";

/**
 * Comments and author edits, against a real MySQL.
 *
 * Three database behaviours carry the comment write paths, and until this
 * suite only fakes had run them:
 *
 *   - `PrismaCommentRepository.insert` locks the parent post with
 *     `SELECT … FOR UPDATE` before inserting, so a comment cannot land on a
 *     post that dies while the reply is in flight;
 *   - `commentCount` moves **relatively**, in the same transaction as the row
 *     that justifies it, and the decrement is floored at zero — on a reply, an
 *     author's delete, and a moderator's hide or restore (SCRUM-806);
 *   - an author's edit or soft delete carries `authorId` in the `WHERE`, so a
 *     non-author's write matches no row.
 *
 * `commentService.test.ts`, `commentEdits.test.ts` and `postEdits.test.ts`
 * cover the same rules against fakes, which have no row lock, no snapshot and
 * none of what `relationMode = "prisma"` turns `updateMany` into: a read of
 * the matching ids, then an update by id alone (SCRUM-559, SCRUM-565).
 *
 * Writes go through `communityServicesFor(client, true)`, built once per
 * simulated request as `createContext` builds it. Where the question is what
 * the repository *decides* — and the service would refuse first and hide the
 * answer — the call is made again one layer down.
 *
 * **Three races are forced rather than left to the scheduler.** A comment
 * racing its post's death, replies whose snapshots predate the lock, and a
 * guarded write arriving while a competing write holds the row each depend on
 * one ordering that `Promise.all` produces only sometimes. The barriers either
 * wrap the client handed to the services, in the way
 * `groupRoleRace.db.test.ts` does, or hold a transaction open on the row
 * (`heldWriteRace`, in `../testing/`), so each run reproduces the exact
 * window.
 *
 * **Needs a real MySQL** and runs only through `yarn test:db`.
 */

const prisma = integrationPrisma();

const RACERS = 8;

/**
 * Racers for the barrier that holds every transaction open at once.
 *
 * Smaller than {@link RACERS} because each held transaction pins a pooled
 * connection until all have arrived. Prisma's default pool is
 * `num_cpus * 2 + 1`, which is 5 on a two-core runner: eight would wait on the
 * pool forever, rather than on each other.
 */
const SNAPSHOT_RACERS = 4;

/**
 * How long a post's death gets to finish while a comment holds the lock.
 *
 * Only the mutated code can finish in that time; the real code is blocked
 * until the barrier opens. A slow machine can therefore hide a mutation, but
 * it can never fail a correct run.
 */
const LOCK_PROBE_MS = 500;

/** One request's services, composed as `createContext` composes them. */
const servicesForRequest = (client: PrismaClient = prisma) =>
  communityServicesFor(client, true);

/** The repositories as `createCommunityServices` builds them, without the services' checks in front. */
const commentRepository = () =>
  new PrismaCommentRepository(prisma as unknown as CommentStore);
const postRepository = () =>
  new PrismaPostRepository(prisma as unknown as PostStore);

const memberActor = (user: User, profile: CommunityProfile): Member => ({
  kind: "member",
  userId: user.id,
  profile: { id: profile.id, handle: profile.handle },
});

/** A member and the actor `resolveActor` would build for them. */
const seedActor = async (): Promise<Member> => {
  const { user, profile } = await seedMember(prisma);
  return memberActor(user, profile);
};

/** A visible post, and its author as an actor who can edit or delete it. */
const seedThread = async (
  overrides: Partial<Pick<CommunityPost, "commentCount" | "hiddenAt">> = {},
): Promise<{ post: CommunityPost; author: Member }> => {
  const author = await seedActor();
  const category = await seedCategory(prisma);
  const post = await seedPost(prisma, {
    authorId: author.userId,
    categoryId: category.id,
    ...overrides,
  });
  return { post, author };
};

/** A comment by `actor`, written through the service so the counter moves. */
const reply = (actor: Member, postId: string, content = "A reply.") =>
  servicesForRequest().comments.create(actor, { postId, content });

const storedCommentCount = async (postId: string): Promise<number> =>
  (
    await prisma.communityPost.findUniqueOrThrow({
      where: { id: postId },
      select: { commentCount: true },
    })
  ).commentCount;

/**
 * Comments that still count: the rows `commentCount` is meant to equal, which
 * are neither deleted nor hidden (SCRUM-806).
 */
const liveCommentRows = (postId: string) =>
  prisma.communityComment.count({
    where: { postId, deletedAt: null, hiddenAt: null },
  });

const storedPost = (postId: string): Promise<CommunityPost> =>
  prisma.communityPost.findUniqueOrThrow({ where: { id: postId } });

const storedComment = (commentId: string): Promise<CommunityComment> =>
  prisma.communityComment.findUniqueOrThrow({ where: { id: commentId } });

/** Count each outcome a set of repository calls reported. */
const tally = <T extends string | boolean>(outcomes: readonly T[]) =>
  outcomes.reduce<Record<string, number>>(
    (counts, outcome) => ({
      ...counts,
      [String(outcome)]: (counts[String(outcome)] ?? 0) + 1,
    }),
    {},
  );

/**
 * Every racer's outcome. Rejections are kept rather than thrown, so a failure
 * reports every error a racer saw, not only the first.
 */
const settle = <T>(calls: Promise<T>[]) =>
  Promise.allSettled(calls).then((results) => ({
    fulfilled: results
      .filter(
        (r): r is PromiseFulfilledResult<Awaited<T>> =>
          r.status === "fulfilled",
      )
      .map((r) => r.value),
    rejected: results
      .filter((r): r is PromiseRejectedResult => r.status === "rejected")
      .map((r) => r.reason as unknown),
  }));

type InteractiveRun = (tx: unknown) => Promise<unknown>;

/**
 * A client whose comment insert stops at a chosen point and waits.
 *
 * `"before-transaction"` stops after the service's visibility check has passed
 * and before the insert's transaction opens — the window in which the post can
 * die unseen. `"after-lock"` stops inside the transaction, just after the
 * `FOR UPDATE` has returned, so the post row is locked while the test acts.
 *
 * Only `$transaction` is intercepted, and the comment insert is the one
 * interactive transaction on the create path, so nothing else is held.
 */
const holdCommentInsert = (stage: "before-transaction" | "after-lock") => {
  const reached = latch();
  const released = latch();

  /** The transaction client, with its one raw query — the lock — followed by the hold. */
  const holdAfterLock = (tx: object) =>
    new Proxy(tx, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property);
        if (property !== "$queryRawUnsafe" || typeof value !== "function") {
          return value;
        }
        return async (...args: unknown[]) => {
          const rows: unknown = await (
            value as (...a: unknown[]) => Promise<unknown>
          ).apply(target, args);
          reached.open();
          await released.wait;
          return rows;
        };
      },
    });

  const client = new Proxy(prisma, {
    get(target, property) {
      if (property !== "$transaction") {
        return Reflect.get(target, property);
      }
      return async (run: InteractiveRun) => {
        if (stage === "before-transaction") {
          reached.open();
          await released.wait;
          return target.$transaction((tx) => run(tx));
        }
        return target.$transaction((tx) => run(holdAfterLock(tx)));
      };
    },
  }) as PrismaClient;

  return { client, reached: reached.wait, release: released.open };
};

/**
 * A client whose every interactive transaction takes its REPEATABLE READ
 * snapshot first, then waits until `callers` transactions have done the same.
 *
 * The technique is `groupRoleRace.db.test.ts`'s. InnoDB fixes a transaction's
 * snapshot at its first plain read, so each insert here runs against a
 * snapshot older than every other racer's commit. A counter written from what
 * that snapshot says would lose updates. A relative `SET comment_count =
 * comment_count + 1` is a current read, and cannot.
 */
const snapshotFirstClient = (callers: number) => {
  let arrived = 0;
  const everyoneArrived = latch();

  return new Proxy(prisma, {
    get(target, property) {
      if (property !== "$transaction") {
        return Reflect.get(target, property);
      }
      return (run: InteractiveRun) =>
        target.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT 1 FROM \`community_post\` LIMIT 1`;
          arrived += 1;
          if (arrived === callers) everyoneArrived.open();
          await everyoneArrived.wait;
          return run(tx);
        });
    },
  }) as PrismaClient;
};

const raceBehindHeldWrite = heldWriteRace(prisma);

/** The repositories over a transaction client, for the competitor's half of a race. */
const postRepositoryIn = (tx: PrismaClient) =>
  new PrismaPostRepository(tx as unknown as PostStore);
/**
 * A comment's hide and restore over a transaction client. The repository's
 * own `hide` opens a transaction, which a transaction client cannot, so the
 * competitor hides through the class a moderator's review uses.
 */
const commentVisibilityIn = (tx: PrismaClient) =>
  new PrismaCommentVisibility(tx);

describe("concurrent comments on one post", () => {
  it("counts every one of eight concurrent replies", async () => {
    const { post } = await seedThread();
    const actors = await Promise.all(
      Array.from({ length: RACERS }, () => seedActor()),
    );

    const { fulfilled, rejected } = await settle(
      actors.map((actor) => reply(actor, post.id)),
    );

    expect(rejected).toEqual([]);
    expect(fulfilled).toHaveLength(RACERS);
    expect(await liveCommentRows(post.id)).toBe(RACERS);
    expect(await storedCommentCount(post.id)).toBe(RACERS);
  });

  it("counts every reply when each transaction's snapshot predates the others' commits, so the increment is relative", async () => {
    // The `FOR UPDATE` serialises these inserts, so the only way for an
    // absolute write (`commentCount = read + 1`) to lose an update is for its
    // read to come from a snapshot taken before the lock. The barrier forces
    // exactly that. Each racer would then write 1 and the count would end at 1.
    const { post } = await seedThread();
    const actors = await Promise.all(
      Array.from({ length: SNAPSHOT_RACERS }, () => seedActor()),
    );
    const client = snapshotFirstClient(SNAPSHOT_RACERS);

    const { fulfilled, rejected } = await settle(
      actors.map((actor) =>
        servicesForRequest(client).comments.create(actor, {
          postId: post.id,
          content: "A reply.",
        }),
      ),
    );

    expect(rejected).toEqual([]);
    expect(fulfilled).toHaveLength(SNAPSHOT_RACERS);
    expect(await liveCommentRows(post.id)).toBe(SNAPSHOT_RACERS);
    expect(await storedCommentCount(post.id)).toBe(SNAPSHOT_RACERS);
  });
});

/**
 * The two ways a post dies while a reply is in flight. Neither removes the
 * row — nothing in Community hard-deletes a post — so the row a `FOR UPDATE`
 * finds is no evidence on its own that the post is alive.
 */
const deaths: ReadonlyArray<
  [
    name: string,
    kill: (post: CommunityPost, author: Member) => Promise<unknown>,
  ]
> = [
  [
    "the author's soft delete",
    (post, author) =>
      servicesForRequest().posts.delete(author, { postId: post.id }),
  ],
  ["a moderator's hide", (post) => postRepository().hide(post.id, new Date())],
];

describe.each(deaths)("a comment racing %s", (_name, kill) => {
  it("refuses the comment when the post dies between the visibility check and the lock", async () => {
    // The service has already read the post as visible, so only the
    // repository's lock is left to notice. The death commits before the
    // insert's transaction opens.
    const { post, author } = await seedThread();
    const replier = await seedActor();
    const { client, reached, release } =
      holdCommentInsert("before-transaction");

    const [outcome] = await Promise.all([
      Promise.allSettled([
        servicesForRequest(client).comments.create(replier, {
          postId: post.id,
          content: "Too late.",
        }),
      ]).then(([result]) => result!),
      reached.then(async () => {
        await kill(post, author);
        release();
      }),
    ]);

    expect(outcome.status).toBe("rejected");
    expect((outcome as PromiseRejectedResult).reason).toBeInstanceOf(
      ContentUnavailableError,
    );
    expect(
      await prisma.communityComment.count({ where: { postId: post.id } }),
    ).toBe(0);
    expect(await storedCommentCount(post.id)).toBe(0);
  });

  it("holds the death back while the comment holds the post's lock, and keeps the count with the row", async () => {
    // The opposite order. The comment has locked the post and is paused before
    // its insert. The death must queue behind that lock, which is the whole of
    // what `FOR UPDATE` adds: a plain read would let the death commit here and
    // the comment land on a post that was already dead.
    const { post, author } = await seedThread();
    const replier = await seedActor();
    const { client, reached, release } = holdCommentInsert("after-lock");

    const comment = Promise.allSettled([
      servicesForRequest(client).comments.create(replier, {
        postId: post.id,
        content: "Just in time.",
      }),
    ]).then(([result]) => result!);
    await reached;

    let deathCommitted = false;
    const death = Promise.allSettled([kill(post, author)]).then(([result]) => {
      deathCommitted = true;
      return result!;
    });
    await Promise.race([death, sleep(LOCK_PROBE_MS)]);
    const deathCommittedUnderLock = deathCommitted;
    release();

    const [commentOutcome, deathOutcome] = await Promise.all([comment, death]);

    expect(deathCommittedUnderLock).toBe(false);
    expect(commentOutcome.status).toBe("fulfilled");
    expect(deathOutcome.status).toBe("fulfilled");
    expect(await liveCommentRows(post.id)).toBe(1);
    expect(await storedCommentCount(post.id)).toBe(1);

    const dead = await storedPost(post.id);
    expect(dead.deletedAt !== null || dead.hiddenAt !== null).toBe(true);
  });
});

describe("comment deletes", () => {
  it("decrements once when one author deletes the same comment eight times at once", async () => {
    // A second post's comment, left alone, shows nothing leaks outside the
    // target thread; a second comment on the same post shows the decrement is
    // one, not "to zero".
    const { post } = await seedThread();
    const { post: bystander } = await seedThread();
    const commenter = await seedActor();
    const target = await reply(commenter, post.id, "Delete me.");
    await reply(commenter, post.id, "Keep me.");
    await reply(commenter, bystander.id, "Elsewhere.");
    expect(await storedCommentCount(post.id)).toBe(2);

    const { fulfilled, rejected } = await settle(
      Array.from({ length: RACERS }, () =>
        servicesForRequest().comments.delete(commenter, {
          commentId: target.id,
        }),
      ),
    );

    // A second delete refuses rather than succeeding quietly, so exactly one
    // racer is told it deleted the comment.
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(RACERS - 1);
    for (const reason of rejected) {
      expect(reason).toBeInstanceOf(ContentUnavailableError);
    }
    expect(await liveCommentRows(post.id)).toBe(1);
    expect(await storedCommentCount(post.id)).toBe(1);
    expect(await storedCommentCount(bystander.id)).toBe(1);
  });

  it("reports exactly one deletion at the repository when the same comment is deleted eight times at once", async () => {
    // The same race one layer down, with the service's visibility read out of
    // the way. Every racer here reaches the guarded write, so if the count it
    // keys off were ids read rather than rows changed, every racer would
    // report a deletion and decrement for it.
    const { post } = await seedThread();
    const commenter = await seedActor();
    const target = await reply(commenter, post.id, "Delete me.");
    await reply(commenter, post.id, "Keep me.");
    const repository = commentRepository();

    const outcomes = await Promise.all(
      Array.from({ length: RACERS }, () =>
        repository.softDeleteByAuthor({
          commentId: target.id,
          authorId: commenter.userId,
          deletedAt: new Date(),
        }),
      ),
    );

    expect(tally(outcomes)).toEqual({ true: 1, false: RACERS - 1 });
    expect(await liveCommentRows(post.id)).toBe(1);
    expect(await storedCommentCount(post.id)).toBe(1);
  });

  it("brings the count to zero when eight authors each delete their own comment at once", async () => {
    const { post } = await seedThread();
    const actors = await Promise.all(
      Array.from({ length: RACERS }, () => seedActor()),
    );
    const comments: PublicComment[] = [];
    for (const actor of actors) {
      comments.push(await reply(actor, post.id));
    }
    expect(await storedCommentCount(post.id)).toBe(RACERS);

    const { rejected } = await settle(
      actors.map((actor, i) =>
        servicesForRequest().comments.delete(actor, {
          commentId: comments[i]!.id,
        }),
      ),
    );

    expect(rejected).toEqual([]);
    expect(await liveCommentRows(post.id)).toBe(0);
    expect(await storedCommentCount(post.id)).toBe(0);
  });

  it("keeps the count equal to the rows while replies and deletes interleave", async () => {
    // Four authors delete while four others reply, each of them twice. The
    // deletes take the post's row lock only at their decrement, the replies at
    // their first statement, so this is where a stale read meeting a
    // relative update would show.
    const { post } = await seedThread();
    const leaving = await Promise.all(
      Array.from({ length: RACERS / 2 }, () => seedActor()),
    );
    const arriving = await Promise.all(
      Array.from({ length: RACERS / 2 }, () => seedActor()),
    );
    const doomed: PublicComment[] = [];
    for (const actor of leaving) {
      doomed.push(await reply(actor, post.id));
    }

    const { rejected } = await settle<unknown>([
      ...leaving.flatMap((actor, i) => [
        servicesForRequest().comments.delete(actor, {
          commentId: doomed[i]!.id,
        }),
        servicesForRequest().comments.delete(actor, {
          commentId: doomed[i]!.id,
        }),
      ]),
      // Two different texts: the same reply twice from one author would be
      // the duplicate-content guard's question (SCRUM-785), not this one.
      ...arriving.flatMap((actor) => [
        reply(actor, post.id, "First reply."),
        reply(actor, post.id, "Second reply."),
      ]),
    ]);

    // Each doubled delete is refused once, as a second delete always is.
    expect(rejected).toHaveLength(RACERS / 2);
    for (const reason of rejected) {
      expect(reason).toBeInstanceOf(ContentUnavailableError);
    }
    expect(await liveCommentRows(post.id)).toBe(RACERS);
    expect(await storedCommentCount(post.id)).toBe(RACERS);
  });
});

describe("the decrement floor", () => {
  it("never takes a drifted count below zero when more comments are deleted than it shows", async () => {
    // `commentCount` is advisory and can drift. Here it reads 1 while three
    // comments exist, the only state in which the `> 0` guard has anything to
    // refuse. All three deletes are genuine, so all three try to decrement.
    // A guard checked against ids read before the first decrement committed,
    // rather than at write time, would end the count at -2.
    const { post } = await seedThread({ commentCount: 1 });
    const actors = await Promise.all(
      Array.from({ length: 3 }, () => seedActor()),
    );
    const comments = await Promise.all(
      actors.map((actor) =>
        prisma.communityComment.create({
          data: { postId: post.id, authorId: actor.userId, content: "Hi." },
        }),
      ),
    );

    const outcomes = await Promise.all(
      actors.map((actor, i) =>
        commentRepository().softDeleteByAuthor({
          commentId: comments[i]!.id,
          authorId: actor.userId,
          deletedAt: new Date(),
        }),
      ),
    );

    expect(tally(outcomes)).toEqual({ true: 3 });
    expect(await liveCommentRows(post.id)).toBe(0);
    expect(await storedCommentCount(post.id)).toBe(0);
  });
});

/**
 * A moderator's hide takes a comment out of `commentCount` and a restore puts
 * it back (SCRUM-806), so a thread's count matches what a reader can see,
 * blocks aside (spec §17.6).
 *
 * The rule has the shape an author's delete has: the guarded write on the
 * comment decides whether anything happened, and the counter moves only if it
 * did, relatively, in the same transaction. **A deleted comment is already
 * out of the count**, so hiding or restoring one leaves the count alone —
 * otherwise a moderator hiding a reported comment its author had since deleted
 * would take it out a second time.
 *
 * Each post starts with more than one reply, so a counter moved twice shows as
 * a wrong number rather than disappearing into the floor.
 */
describe("a moderator's hide and restore of a comment", () => {
  const hiddenAt = new Date("2026-12-09T12:00:00.000Z");

  /** A post with `count` replies through the service, and the first of them. */
  const seedReplies = async (count: number) => {
    const { post } = await seedThread();
    const commenters: Member[] = [];
    const replies: PublicComment[] = [];
    for (let i = 0; i < count; i++) {
      const commenter = await seedActor();
      commenters.push(commenter);
      replies.push(await reply(commenter, post.id, `Reply ${i}.`));
    }
    return { post, commenter: commenters[0]!, comment: replies[0]! };
  };

  it("lowers the count when a comment is hidden and raises it when the comment is restored", async () => {
    const { post, comment } = await seedReplies(3);
    expect(await storedCommentCount(post.id)).toBe(3);

    await expect(commentRepository().hide(comment.id, hiddenAt)).resolves.toBe(
      true,
    );
    expect(await storedCommentCount(post.id)).toBe(2);
    expect(await liveCommentRows(post.id)).toBe(2);

    await expect(commentRepository().unhide(comment.id)).resolves.toBe(true);
    expect(await storedCommentCount(post.id)).toBe(3);
    expect(await liveCommentRows(post.id)).toBe(3);
  });

  it("moves the count once when the same comment is hidden eight times at once, and once when it is restored eight times at once", async () => {
    const { post, comment } = await seedReplies(3);

    const hides = await Promise.all(
      Array.from({ length: RACERS }, () =>
        commentRepository().hide(comment.id, hiddenAt),
      ),
    );
    expect(hides.filter(Boolean)).toHaveLength(1);
    expect(await storedCommentCount(post.id)).toBe(2);

    const restores = await Promise.all(
      Array.from({ length: RACERS }, () =>
        commentRepository().unhide(comment.id),
      ),
    );
    expect(restores.filter(Boolean)).toHaveLength(1);
    expect(await storedCommentCount(post.id)).toBe(3);
  });

  it("leaves the count alone when a comment its author deleted is hidden and then restored", async () => {
    const { post, commenter, comment } = await seedReplies(3);
    await expect(
      commentRepository().softDeleteByAuthor({
        commentId: comment.id,
        authorId: commenter.userId,
        deletedAt: new Date(),
      }),
    ).resolves.toBe(true);
    expect(await storedCommentCount(post.id)).toBe(2);

    await expect(commentRepository().hide(comment.id, hiddenAt)).resolves.toBe(
      true,
    );
    expect(await storedCommentCount(post.id)).toBe(2);

    await expect(commentRepository().unhide(comment.id)).resolves.toBe(true);
    expect(await storedCommentCount(post.id)).toBe(2);
    expect(await liveCommentRows(post.id)).toBe(2);
  });

  it("never takes a drifted count below zero when a comment is hidden", async () => {
    const { post, comment } = await seedReplies(2);
    await prisma.communityPost.update({
      where: { id: post.id },
      data: { commentCount: 0 },
    });

    await expect(commentRepository().hide(comment.id, hiddenAt)).resolves.toBe(
      true,
    );
    expect(await storedCommentCount(post.id)).toBe(0);
  });

  it("moves only the hidden comment's own post", async () => {
    const { post, comment } = await seedReplies(2);
    const { post: other } = await seedReplies(2);

    await commentRepository().hide(comment.id, hiddenAt);

    expect(await storedCommentCount(post.id)).toBe(1);
    expect(await storedCommentCount(other.id)).toBe(2);
  });

  it("rolls the count back with the hide when the transaction it ran in fails", async () => {
    const { post, comment } = await seedReplies(2);

    await expect(
      prisma.$transaction(async (tx) => {
        await commentVisibilityIn(tx as PrismaClient).hide(
          comment.id,
          hiddenAt,
        );
        throw new Error("injected: the review failed after the hide");
      }),
    ).rejects.toThrow("injected");

    expect((await storedComment(comment.id)).hiddenAt).toBeNull();
    expect(await storedCommentCount(post.id)).toBe(2);
  });
});

describe("a post edit or delete by someone other than its author", () => {
  it("is refused by the service with NOT_AUTHOR and changes nothing", async () => {
    const { post } = await seedThread();
    const stranger = await seedActor();

    await expect(
      servicesForRequest().posts.edit(stranger, {
        postId: post.id,
        title: "Hijacked",
        content: "Not yours.",
      }),
    ).rejects.toBeInstanceOf(NotAuthorError);
    await expect(
      servicesForRequest().posts.delete(stranger, { postId: post.id }),
    ).rejects.toBeInstanceOf(NotAuthorError);

    expect(await storedPost(post.id)).toEqual(post);
  });

  it("matches no row at the repository, because the author is in the WHERE", async () => {
    // The service refuses before the write, so it would hide a `WHERE` that had
    // lost its `authorId`. Here the write is the only check.
    const { post } = await seedThread();
    const stranger = await seedActor();
    const repository = postRepository();

    expect(
      await repository.editByAuthor({
        postId: post.id,
        authorId: stranger.userId,
        title: "Hijacked",
        content: "Not yours.",
        editedAt: new Date(),
      }),
    ).toBeNull();
    expect(
      await repository.softDeleteByAuthor({
        postId: post.id,
        authorId: stranger.userId,
        deletedAt: new Date(),
      }),
    ).toBe(false);

    expect(await storedPost(post.id)).toEqual(post);
  });
});

describe("a post edit or delete by its author", () => {
  it("rewrites the title and body without moving dateCreated", async () => {
    const { post, author } = await seedThread();

    const edited = await servicesForRequest().posts.edit(author, {
      postId: post.id,
      title: "Revised title",
      content: "Revised body.",
    });

    expect(edited).toMatchObject({
      id: post.id,
      title: "Revised title",
      content: "Revised body.",
    });
    const stored = await storedPost(post.id);
    expect(stored).toMatchObject({
      title: "Revised title",
      content: "Revised body.",
      dateCreated: post.dateCreated,
    });
    expect(stored.editedAt).not.toBeNull();
  });

  it("sets deletedAt and keeps the row", async () => {
    const { post, author } = await seedThread();

    await servicesForRequest().posts.delete(author, { postId: post.id });

    expect((await storedPost(post.id)).deletedAt).not.toBeNull();
  });
});

describe("a comment edit or delete by someone other than its author", () => {
  it("is refused by the service with NOT_AUTHOR and changes nothing", async () => {
    const { post } = await seedThread();
    const commenter = await seedActor();
    const stranger = await seedActor();
    const comment = await reply(commenter, post.id, "Mine.");
    const before = await storedComment(comment.id);

    await expect(
      servicesForRequest().comments.edit(stranger, {
        commentId: comment.id,
        content: "Not yours.",
      }),
    ).rejects.toBeInstanceOf(NotAuthorError);
    await expect(
      servicesForRequest().comments.delete(stranger, {
        commentId: comment.id,
      }),
    ).rejects.toBeInstanceOf(NotAuthorError);

    expect(await storedComment(comment.id)).toEqual(before);
    expect(await storedCommentCount(post.id)).toBe(1);
  });

  it("matches no row at the repository, because the author is in the WHERE", async () => {
    const { post } = await seedThread();
    const commenter = await seedActor();
    const stranger = await seedActor();
    const comment = await reply(commenter, post.id, "Mine.");
    const before = await storedComment(comment.id);
    const repository = commentRepository();

    expect(
      await repository.editByAuthor({
        commentId: comment.id,
        authorId: stranger.userId,
        content: "Not yours.",
        editedAt: new Date(),
      }),
    ).toBeNull();
    expect(
      await repository.softDeleteByAuthor({
        commentId: comment.id,
        authorId: stranger.userId,
        deletedAt: new Date(),
      }),
    ).toBe(false);

    expect(await storedComment(comment.id)).toEqual(before);
    expect(await storedCommentCount(post.id)).toBe(1);
  });
});

describe("a comment edit or delete by its author", () => {
  it("rewrites the body", async () => {
    const { post } = await seedThread();
    const commenter = await seedActor();
    const comment = await reply(commenter, post.id, "First draft.");

    const edited = await servicesForRequest().comments.edit(commenter, {
      commentId: comment.id,
      content: "Second draft.",
    });

    expect(edited).toMatchObject({ id: comment.id, content: "Second draft." });
    const stored = await storedComment(comment.id);
    expect(stored.content).toBe("Second draft.");
    expect(stored.editedAt).not.toBeNull();
  });

  it("sets deletedAt, keeps the row and decrements the count", async () => {
    const { post } = await seedThread();
    const commenter = await seedActor();
    const comment = await reply(commenter, post.id);
    expect(await storedCommentCount(post.id)).toBe(1);

    await servicesForRequest().comments.delete(commenter, {
      commentId: comment.id,
    });

    expect((await storedComment(comment.id)).deletedAt).not.toBeNull();
    expect(await storedCommentCount(post.id)).toBe(0);
  });

  it("stores the deletedAt it was given, to the millisecond, through the raw UPDATE", async () => {
    // The soft delete binds a `Date` into raw SQL rather than handing it to a
    // delegate, so this is the one place it could pick up the process's zone
    // or lose its milliseconds. CI runs this suite in UTC and in New York.
    const { post } = await seedThread();
    const commenter = await seedActor();
    const comment = await reply(commenter, post.id);
    const deletedAt = new Date("2026-03-08T07:30:15.123Z");

    expect(
      await commentRepository().softDeleteByAuthor({
        commentId: comment.id,
        authorId: commenter.userId,
        deletedAt,
      }),
    ).toBe(true);

    expect((await storedComment(comment.id)).deletedAt).toEqual(deletedAt);
  });
});

/**
 * A guarded write that arrives while a competing write holds the row
 * (SCRUM-777).
 *
 * Every method here carries its guard in a `WHERE` — `hiddenAt IS NULL`,
 * `deletedAt IS NULL`, `hiddenAt IS NOT NULL` — and documents it as "the
 * statement that writes is the statement that decides". Each test makes that
 * claim concrete: the competitor's write is applied and uncommitted, the
 * subject queues behind it, and once the competitor commits the subject's guard
 * must see the committed row and refuse. Exactly one of the two wins.
 *
 * The order is the one that matters. An edit that commits *before* a hide is
 * an ordinary edit followed by an ordinary hide; it is the edit arriving after
 * the hide that must not land.
 */
describe("a guarded post write racing a write that holds the row", () => {
  const firstHide = new Date("2026-11-30T12:00:00.111Z");
  const secondHide = new Date("2026-11-30T12:00:05.222Z");

  it("refuses an author's edit queued behind a moderator's hide, and leaves the hidden post as it was", async () => {
    const { post, author } = await seedThread();

    const race = await raceBehindHeldWrite(
      (tx) => postRepositoryIn(tx).hide(post.id, firstHide),
      () =>
        postRepository().editByAuthor({
          postId: post.id,
          authorId: author.userId,
          title: "Rewritten after the hide",
          content: "This should never be stored.",
          editedAt: new Date(),
        }),
    );

    expect(race.competitor).toBe(true);
    expect(valueOf(race.subject)).toBeNull();
    expect(await storedPost(post.id)).toEqual({
      ...post,
      hiddenAt: firstHide,
    });
  });

  it("refuses an author's soft delete queued behind a moderator's hide, so deletedAt never covers the hide", async () => {
    const { post, author } = await seedThread();

    const race = await raceBehindHeldWrite(
      (tx) => postRepositoryIn(tx).hide(post.id, firstHide),
      () =>
        postRepository().softDeleteByAuthor({
          postId: post.id,
          authorId: author.userId,
          deletedAt: new Date(),
        }),
    );

    expect(race.competitor).toBe(true);
    expect(valueOf(race.subject)).toBe(false);
    const stored = await storedPost(post.id);
    expect(stored.deletedAt).toBeNull();
    expect(stored.hiddenAt).toEqual(firstHide);
  });

  it("reports one hide when a second is queued behind the first, and keeps the first hide's timestamp", async () => {
    const { post } = await seedThread();

    const race = await raceBehindHeldWrite(
      (tx) => postRepositoryIn(tx).hide(post.id, firstHide),
      () => postRepository().hide(post.id, secondHide),
    );

    expect(race.competitor).toBe(true);
    expect(valueOf(race.subject)).toBe(false);
    expect((await storedPost(post.id)).hiddenAt).toEqual(firstHide);
  });

  it("reports one restore when a second is queued behind the first", async () => {
    const { post } = await seedThread({ hiddenAt: firstHide });

    const race = await raceBehindHeldWrite(
      (tx) => postRepositoryIn(tx).unhide(post.id),
      () => postRepository().unhide(post.id),
    );

    expect(race.competitor).toBe(true);
    expect(valueOf(race.subject)).toBe(false);
    expect((await storedPost(post.id)).hiddenAt).toBeNull();
  });
});

describe("a guarded comment write racing a write that holds the row", () => {
  const firstHide = new Date("2026-11-30T12:00:00.111Z");
  const secondHide = new Date("2026-11-30T12:00:05.222Z");

  /**
   * A visible post with two comments on it, through the service so the count
   * moves. The bystander's reply keeps the count at 2, so a hide that lowered
   * it twice shows as 0 rather than disappearing into the floor.
   */
  const seedComment = async () => {
    const { post } = await seedThread();
    const commenter = await seedActor();
    await reply(await seedActor(), post.id, "A bystander's reply.");
    const comment = await reply(commenter, post.id, "As first written.");
    return { post, commenter, comment: await storedComment(comment.id) };
  };

  it("refuses an author's edit queued behind a moderator's hide, and leaves the hidden comment as it was", async () => {
    const { commenter, comment } = await seedComment();

    const race = await raceBehindHeldWrite(
      (tx) => commentVisibilityIn(tx).hide(comment.id, firstHide),
      () =>
        commentRepository().editByAuthor({
          commentId: comment.id,
          authorId: commenter.userId,
          content: "This should never be stored.",
          editedAt: new Date(),
        }),
    );

    expect(race.competitor).toBe(true);
    expect(valueOf(race.subject)).toBeNull();
    expect(await storedComment(comment.id)).toEqual({
      ...comment,
      hiddenAt: firstHide,
    });
  });

  it("refuses an author's soft delete queued behind a moderator's hide, so the count moves once, for the hide", async () => {
    // Already a raw `UPDATE` since SCRUM-772; pinned here in the same race so
    // the comment's author writes are covered as the post's are.
    const { post, commenter, comment } = await seedComment();

    const race = await raceBehindHeldWrite(
      (tx) => commentVisibilityIn(tx).hide(comment.id, firstHide),
      () =>
        commentRepository().softDeleteByAuthor({
          commentId: comment.id,
          authorId: commenter.userId,
          deletedAt: new Date(),
        }),
    );

    expect(race.competitor).toBe(true);
    expect(valueOf(race.subject)).toBe(false);
    const stored = await storedComment(comment.id);
    expect(stored.deletedAt).toBeNull();
    expect(stored.hiddenAt).toEqual(firstHide);
    expect(await storedCommentCount(post.id)).toBe(1);
    expect(await liveCommentRows(post.id)).toBe(1);
  });

  it("reports one hide when a second is queued behind the first, keeps the first hide's timestamp, and lowers the count once", async () => {
    const { post, comment } = await seedComment();

    const race = await raceBehindHeldWrite(
      (tx) => commentVisibilityIn(tx).hide(comment.id, firstHide),
      () => commentRepository().hide(comment.id, secondHide),
    );

    expect(race.competitor).toBe(true);
    expect(valueOf(race.subject)).toBe(false);
    expect((await storedComment(comment.id)).hiddenAt).toEqual(firstHide);
    expect(await storedCommentCount(post.id)).toBe(1);
  });

  it("reports one restore when a second is queued behind the first, and raises the count once", async () => {
    const { post, comment } = await seedComment();
    await commentRepository().hide(comment.id, firstHide);
    expect(await storedCommentCount(post.id)).toBe(1);

    const race = await raceBehindHeldWrite(
      (tx) => commentVisibilityIn(tx).unhide(comment.id),
      () => commentRepository().unhide(comment.id),
    );

    expect(race.competitor).toBe(true);
    expect(valueOf(race.subject)).toBe(false);
    expect((await storedComment(comment.id)).hiddenAt).toBeNull();
    expect(await storedCommentCount(post.id)).toBe(2);
  });
});

/**
 * Spec §8.3's duplicate-content guard (SCRUM-785), against a real MySQL.
 *
 * The rule — what counts as the same text, how long the window is, which rows
 * count — is pinned against fakes in `service.test.ts` and
 * `commentService.test.ts`. What only a database can show is that each lookup
 * returns the rows the port describes, and that MySQL answers it from an
 * index range rather than from every row the author ever wrote.
 */
describe("the duplicate-content guard", () => {
  const MINUTE = 60 * 1000;
  const ago = (ms: number) => new Date(Date.now() - ms);

  type TablePlan = { key?: string; access_type: string };

  /**
   * The plan for a statement with the lookup's predicates.
   *
   * **A hand-written mirror of the Prisma query, not a capture of it.** The
   * predicates and their columns are the ones `recentContentByAuthor` and
   * `recentContentByAuthorOnPost` send; Prisma adds the full column list and
   * backticks, neither of which changes the access path. `ANALYZE TABLE`
   * first, so the optimizer chooses from current statistics rather than from
   * an empty table's.
   *
   * **`FORMAT=JSON`, read by name.** Prisma returns a raw result's columns as
   * `f0`, `f1`, … when it cannot type them, so a tabular `EXPLAIN` would be
   * read by position. The JSON plan arrives as the single column of a single
   * row and names its fields.
   */
  const plan = async (
    table: "community_post" | "community_comment",
    sql: string,
    ...values: unknown[]
  ): Promise<TablePlan> => {
    await prisma.$queryRawUnsafe(`ANALYZE TABLE ${table}`);
    const rows = await prisma.$queryRawUnsafe<Record<string, unknown>[]>(
      `EXPLAIN FORMAT=JSON ${sql}`,
      ...values,
    );
    expect(rows).toHaveLength(1);
    const [json] = Object.values(rows[0]!);
    const parsed = JSON.parse(String(json)) as {
      query_block: { table: TablePlan };
    };
    return parsed.query_block.table;
  };

  it("finds the author's recent posts in every category, leaving deleted ones out and keeping hidden ones", async () => {
    const author = await seedActor();
    const other = await seedActor();
    const parking = await seedCategory(prisma);
    const commuting = await seedCategory(prisma);
    const seed = (
      overrides: Partial<
        Pick<
          CommunityPost,
          "content" | "dateCreated" | "deletedAt" | "hiddenAt" | "categoryId"
        >
      > & { authorId?: string },
    ) =>
      seedPost(prisma, {
        authorId: author.userId,
        categoryId: parking.id,
        ...overrides,
      });

    await seed({ content: "recent", dateCreated: ago(5 * MINUTE) });
    await seed({
      content: "recent, other category",
      categoryId: commuting.id,
      dateCreated: ago(10 * MINUTE),
    });
    await seed({
      content: "recent, hidden",
      dateCreated: ago(15 * MINUTE),
      hiddenAt: ago(MINUTE),
    });
    await seed({
      content: "recent, deleted",
      dateCreated: ago(20 * MINUTE),
      deletedAt: ago(MINUTE),
    });
    await seed({ content: "too old", dateCreated: ago(90 * MINUTE) });
    await seed({
      content: "someone else's",
      authorId: other.userId,
      dateCreated: ago(5 * MINUTE),
    });

    const found = await postRepository().recentContentByAuthor({
      authorId: author.userId,
      since: ago(60 * MINUTE),
    });

    expect([...found].sort()).toEqual(
      ["recent", "recent, hidden", "recent, other category"].sort(),
    );
  });

  it("finds the author's recent replies on one post only, leaving deleted ones out and keeping hidden ones", async () => {
    const { post } = await seedThread();
    const { post: elsewhere } = await seedThread();
    const author = await seedActor();
    const other = await seedActor();
    const seed = (
      content: string,
      overrides: Partial<
        Pick<
          CommunityComment,
          "dateCreated" | "deletedAt" | "hiddenAt" | "postId" | "authorId"
        >
      > = {},
    ) =>
      prisma.communityComment.create({
        data: {
          postId: post.id,
          authorId: author.userId,
          content,
          dateCreated: ago(5 * MINUTE),
          ...overrides,
        },
      });

    await seed("recent");
    await seed("recent, hidden", { hiddenAt: ago(MINUTE) });
    await seed("recent, deleted", { deletedAt: ago(MINUTE) });
    await seed("too old", { dateCreated: ago(90 * MINUTE) });
    await seed("on another post", { postId: elsewhere.id });
    await seed("someone else's", { authorId: other.userId });

    const found = await commentRepository().recentContentByAuthorOnPost({
      postId: post.id,
      authorId: author.userId,
      since: ago(60 * MINUTE),
    });

    expect([...found].sort()).toEqual(["recent", "recent, hidden"].sort());
  });

  it("refuses a second identical post and a second identical reply through the services", async () => {
    const author = await seedActor();
    const category = await seedCategory(prisma);
    const draft = {
      categorySlug: category.slug,
      title: "Best lot near ISEC?",
      content: "Looking for something under $10 a day.",
    };

    const post = await servicesForRequest().posts.create(author, draft);
    await expect(
      servicesForRequest().posts.create(author, {
        ...draft,
        title: "Another title",
      }),
    ).rejects.toThrow(DuplicateContentError);

    await servicesForRequest().comments.create(author, {
      postId: post.id,
      content: "Bumping this.",
    });
    await expect(
      servicesForRequest().comments.create(author, {
        postId: post.id,
        content: "bumping   THIS.",
      }),
    ).rejects.toThrow(DuplicateContentError);

    expect(
      await prisma.communityPost.count({ where: { authorId: author.userId } }),
    ).toBe(1);
    expect(await liveCommentRows(post.id)).toBe(1);
  });

  it("reads a post lookup as a range on (author_id, date_created, id)", async () => {
    // Several authors with history on both sides of the window, so the plan
    // is chosen over a table that looks like a feed, not an empty one.
    const category = await seedCategory(prisma);
    const authors = await Promise.all(
      Array.from({ length: 4 }, () => seedActor()),
    );
    for (const author of authors) {
      for (let i = 0; i < 6; i++) {
        await seedPost(prisma, {
          authorId: author.userId,
          categoryId: category.id,
          dateCreated: ago(i * 30 * MINUTE),
        });
      }
    }

    const row = await plan(
      "community_post",
      "SELECT content FROM community_post WHERE author_id = ? AND date_created > ? AND deleted_at IS NULL",
      authors[0]!.userId,
      ago(60 * MINUTE),
    );

    expect(row.key).toBe("community_post_author_id_date_created_id_idx");
    expect(row.access_type).toBe("range");
  });

  it("reads a reply lookup as a range on (post_id, date_created, id), not every comment the author wrote", async () => {
    // A prolific author: many replies across many threads and few on the one
    // being checked. That is the case where the single-column author index
    // would be the wrong choice, so it is the case the plan has to get right.
    const author = await seedActor();
    const threads = await Promise.all(
      Array.from({ length: 8 }, () => seedThread()),
    );
    for (const { post } of threads) {
      for (let i = 0; i < 4; i++) {
        await prisma.communityComment.create({
          data: {
            postId: post.id,
            authorId: author.userId,
            content: `Reply ${i}`,
            dateCreated: ago(i * 30 * MINUTE),
          },
        });
      }
    }

    const row = await plan(
      "community_comment",
      "SELECT content FROM community_comment WHERE post_id = ? AND date_created > ? AND author_id = ? AND deleted_at IS NULL",
      threads[0]!.post.id,
      ago(60 * MINUTE),
      author.userId,
    );

    expect(row.key).toBe("community_comment_post_id_date_created_id_idx");
    expect(row.access_type).toBe("range");
  });
});

/**
 * The "All" feed, the landing page, against a real MySQL (SCRUM-788).
 *
 * With no category chosen, the feed query has no `categoryId` to lead with,
 * so none of the `categoryId`-led cursor tuples can serve it. Before
 * `@@index([dateCreated, id])` and `@@index([voteCount, id])` existed, every
 * page of it was a full scan of `community_post` and a filesort. What this
 * pins is that both orders, first page and cursor page alike, are read in
 * index order and stop at the limit.
 *
 * **Two hundred posts, because the plan depends on the row count.** Below
 * roughly twice the page size MySQL rightly prefers to read the whole table
 * and sort it, since it reads every row either way; measured on 8.0, the
 * crossover for rows this small falls between 50 and 100. Two hundred keeps a
 * clear margin without making the seed slow.
 */
describe("the All feed's plan", () => {
  const POSTS = 200;
  const PAGE = 21;

  type FeedPlan = {
    key?: string;
    access_type: string;
    using_filesort: boolean;
  };

  /**
   * The plan for the feed query in one order.
   *
   * A hand-written mirror of what `PrismaPostRepository.list` sends with
   * `categoryId: null` and no search or block list: the same predicates,
   * keyset `OR` and `ORDER BY … LIMIT … OFFSET`. Prisma's full column list and
   * backticks do not change the access path. `ANALYZE TABLE` first, for the
   * reason the duplicate-content guard's `plan` gives.
   *
   * A sorted query nests its table under `ordering_operation`, which is also
   * where MySQL reports whether it had to filesort.
   */
  const feedPlan = async (
    sql: string,
    ...values: unknown[]
  ): Promise<FeedPlan> => {
    await prisma.$queryRawUnsafe("ANALYZE TABLE community_post");
    const rows = await prisma.$queryRawUnsafe<Record<string, unknown>[]>(
      `EXPLAIN FORMAT=JSON ${sql}`,
      ...values,
    );
    expect(rows).toHaveLength(1);
    const [json] = Object.values(rows[0]!);
    const parsed = JSON.parse(String(json)) as {
      query_block: {
        ordering_operation?: {
          using_filesort: boolean;
          table: Omit<FeedPlan, "using_filesort">;
        };
      };
    };
    const ordering = parsed.query_block.ordering_operation;
    if (!ordering) throw new Error("the plan has no ordering operation");
    return { ...ordering.table, using_filesort: ordering.using_filesort };
  };

  const VISIBLE = "deleted_at IS NULL AND hidden_at IS NULL";

  /**
   * Posts across two categories, so the `categoryId`-led tuples are there to
   * be wrongly chosen, with a few hidden and deleted among them.
   */
  const seedFeed = async (): Promise<CommunityPost[]> => {
    const author = await seedActor();
    const categories = [await seedCategory(prisma), await seedCategory(prisma)];
    const now = Date.now();
    await prisma.communityPost.createMany({
      data: Array.from({ length: POSTS }, (_, i) => ({
        authorId: author.userId,
        categoryId: categories[i % 2]!.id,
        title: `Post ${i}`,
        content: `Body ${i}`,
        voteCount: i % 7,
        hiddenAt: i % 25 === 0 ? new Date(now) : null,
        deletedAt: i % 31 === 0 ? new Date(now) : null,
        dateCreated: new Date(now - i * 60 * 1000),
      })),
    });
    return prisma.communityPost.findMany();
  };

  it.each([
    {
      order: "New",
      key: "community_post_date_created_id_idx",
      orderBy: "date_created DESC, id DESC",
    },
    {
      order: "Top",
      key: "community_post_vote_count_id_idx",
      orderBy: "vote_count DESC, id DESC",
    },
  ])(
    "reads the first page of $order in index order, with no filesort",
    async ({ key, orderBy }) => {
      await seedFeed();

      const row = await feedPlan(
        `SELECT id FROM community_post WHERE ${VISIBLE} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
        PAGE,
        0,
      );

      expect(row.key).toBe(key);
      expect(row.using_filesort).toBe(false);
    },
  );

  it("reads a later page of New from the cursor onward, with no filesort", async () => {
    const posts = await seedFeed();
    const cursor = [...posts].sort(
      (a, b) =>
        b.dateCreated.getTime() - a.dateCreated.getTime() ||
        (a.id < b.id ? 1 : -1),
    )[PAGE - 1]!;

    const row = await feedPlan(
      `SELECT id FROM community_post WHERE ${VISIBLE} AND (date_created < ? OR (date_created = ? AND id < ?)) ORDER BY date_created DESC, id DESC LIMIT ? OFFSET ?`,
      cursor.dateCreated,
      cursor.dateCreated,
      cursor.id,
      PAGE,
      0,
    );

    expect(row.key).toBe("community_post_date_created_id_idx");
    expect(row.using_filesort).toBe(false);
  });

  it("reads a later page of Top from the cursor onward, with no filesort", async () => {
    const posts = await seedFeed();
    const cursor = [...posts].sort(
      (a, b) => b.voteCount - a.voteCount || (a.id < b.id ? 1 : -1),
    )[PAGE - 1]!;

    const row = await feedPlan(
      `SELECT id FROM community_post WHERE ${VISIBLE} AND (vote_count < ? OR (vote_count = ? AND id < ?)) ORDER BY vote_count DESC, id DESC LIMIT ? OFFSET ?`,
      cursor.voteCount,
      cursor.voteCount,
      cursor.id,
      PAGE,
      0,
    );

    expect(row.key).toBe("community_post_vote_count_id_idx");
    expect(row.using_filesort).toBe(false);
  });
});

/**
 * The moderator view's two reads (SCRUM-819), against a real MySQL.
 *
 * `moderatorThread.test.ts` covers the service against fakes. What only a
 * database can show is that the Prisma predicates admit what the port says —
 * hidden rows in, author-deleted rows out, no block filter — and that moving
 * `list` onto the shared keyset helper left the student thread exactly as it
 * was: hidden and blocked-author replies still absent.
 */
describe("the moderator thread reads", () => {
  it("finds a hidden post for a moderator, while the student read still refuses it", async () => {
    const { post } = await seedThread({ hiddenAt: new Date() });

    expect(await postRepository().findForModeratorById(post.id)).toMatchObject({
      id: post.id,
    });
    expect(await postRepository().findVisibleById(post.id, [])).toBeNull();
  });

  it("refuses a post its author deleted, even for a moderator", async () => {
    const { post } = await seedThread();
    await prisma.communityPost.update({
      where: { id: post.id },
      data: { deletedAt: new Date() },
    });

    expect(await postRepository().findForModeratorById(post.id)).toBeNull();
  });

  it("pages a thread with hidden and blocked-author replies in, deleted ones out, and leaves the student thread as it was", async () => {
    const { post } = await seedThread();
    const replier = await seedActor();
    const blocked = await seedActor();
    const at = (minute: number) =>
      new Date(`2026-02-01T00:${String(minute).padStart(2, "0")}:00.000Z`);
    const seed = (
      content: string,
      minute: number,
      overrides: Partial<
        Pick<CommunityComment, "deletedAt" | "hiddenAt" | "authorId">
      > = {},
    ) =>
      prisma.communityComment.create({
        data: {
          postId: post.id,
          authorId: replier.userId,
          content,
          dateCreated: at(minute),
          ...overrides,
        },
      });

    const visible = await seed("visible", 1);
    const hidden = await seed("hidden", 2, { hiddenAt: at(30) });
    await seed("deleted", 3, { deletedAt: at(30) });
    const byBlocked = await seed("by a block counterpart", 4, {
      authorId: blocked.userId,
    });

    const firstPage = await commentRepository().listForModerator({
      postId: post.id,
      after: null,
      limit: 2,
    });
    expect(firstPage.map((row) => row.id)).toEqual([visible.id, hidden.id]);

    const last = firstPage[firstPage.length - 1]!;
    const secondPage = await commentRepository().listForModerator({
      postId: post.id,
      after: { sort: "new", dateCreated: last.dateCreated, id: last.id },
      limit: 2,
    });
    expect(secondPage.map((row) => row.id)).toEqual([byBlocked.id]);

    const studentThread = await commentRepository().list({
      postId: post.id,
      after: null,
      limit: 10,
      excludeAuthorIds: [blocked.userId],
    });
    expect(studentThread.map((row) => row.id)).toEqual([visible.id]);
  });

  it("writes the read to the admin audit log, through the real host", async () => {
    const { post } = await seedThread({ hiddenAt: new Date() });
    const { user, profile } = await seedMember(prisma);

    const thread = await servicesForRequest().moderatorThreads.read(
      {
        kind: "moderator",
        userId: user.id,
        profile: { id: profile.id, handle: profile.handle },
      },
      { postId: post.id },
    );

    expect(thread.post.hidden).toBe(true);
    const rows = await prisma.adminAuditLog.findMany({
      where: { actorId: user.id },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "community.moderation.thread",
      targetId: post.id,
    });
    expect(JSON.parse(rows[0]!.metadata!)).toEqual({
      postHidden: true,
      hiddenCommentIds: [],
    });
  });
});
