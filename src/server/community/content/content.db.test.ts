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
import { ContentUnavailableError, NotAuthorError } from "../shared/errors";
import type { PublicComment } from "./public";
import { seedCategory, seedMember, seedPost } from "../testing/dbFixtures";
import {
  PrismaCommentRepository,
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
 *     that justifies it, and the decrement is floored at zero;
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
 * one ordering that `Promise.all` produces only sometimes. The barriers below
 * either wrap the client handed to the services, in the way
 * `groupRoleRace.db.test.ts` does, or hold a transaction open on the row, so
 * each run reproduces the exact window.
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

/** Comments that still count: the rows `commentCount` is meant to equal. */
const liveCommentRows = (postId: string) =>
  prisma.communityComment.count({ where: { postId, deletedAt: null } });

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

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A one-shot latch: `wait` resolves once `open` has been called. */
const latch = () => {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
};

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

/** How long {@link untilAnUpdateIsWaiting} looks for the subject before failing. */
const LOCK_WAIT_DEADLINE_MS = 5_000;

/**
 * Resolves once another connection is inside an `UPDATE`, or once `settled`
 * says the subject finished without reaching one.
 *
 * While {@link raceBehindHeldWrite}'s competitor holds the row, any `UPDATE` of
 * that row cannot finish, so "a connection is executing an `UPDATE`" means the
 * subject is queued on the lock. **The processlist, not
 * `information_schema.innodb_trx`**: measured on mysql:8.0, an autocommit
 * `UPDATE` blocked on the row showed as `updating` in the processlist and was
 * absent from `innodb_trx` for the whole five seconds it waited.
 *
 * The processlist is global, which is safe only because the integration
 * project runs one suite at a time (`maxWorkers: 1`). The `REGEXP` allows for
 * the leading whitespace a template-literal `$executeRaw` sends.
 */
const untilAnUpdateIsWaiting = async (
  settled: () => boolean,
): Promise<void> => {
  const deadline = Date.now() + LOCK_WAIT_DEADLINE_MS;
  while (!settled()) {
    const [row] = await prisma.$queryRaw<Array<{ waiting: bigint }>>`
      SELECT COUNT(*) AS waiting
      FROM information_schema.PROCESSLIST
      WHERE ID <> CONNECTION_ID()
        AND COMMAND <> 'Sleep'
        AND INFO REGEXP '^[[:space:]]*UPDATE'
    `;
    if (Number(row?.waiting ?? 0) > 0) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `The subject neither queued on the held row nor finished within ${LOCK_WAIT_DEADLINE_MS}ms.`,
      );
    }
    await sleep(10);
  }
};

/**
 * Runs `subject` while `competitor`'s write is applied but not yet committed.
 *
 * The sequence is the window SCRUM-777 is about, forced:
 *
 *   1. `competitor` writes inside a transaction the test holds open, so the row
 *      is exclusively locked and its new value is invisible to anyone else.
 *   2. `subject` starts. Whatever it reads first sees the row as it was before
 *      the competitor; whatever it writes queues behind the lock. The test
 *      waits until MySQL reports it queued (or until it finishes without
 *      needing to).
 *   3. The competitor commits, and the subject's write proceeds.
 *
 * A guard MySQL evaluates in the subject's own `UPDATE` is re-checked against
 * the committed row once the lock is granted, and refuses. A guard checked by
 * an earlier read — which is what `updateMany` under `relationMode = "prisma"`
 * does — has already passed, and the update by id alone goes through.
 */
const raceBehindHeldWrite = async <C, S>(
  competitor: (tx: PrismaClient) => Promise<C>,
  subject: () => Promise<S>,
): Promise<{ competitor: C; subject: PromiseSettledResult<S> }> => {
  const held = latch();
  const released = latch();

  const competing = prisma.$transaction(
    async (tx) => {
      const outcome = await competitor(tx as unknown as PrismaClient);
      held.open();
      await released.wait;
      return outcome;
    },
    // Longer than the poll's deadline, so a subject that never queues fails
    // with the poll's message rather than with Prisma's transaction timeout.
    { timeout: LOCK_WAIT_DEADLINE_MS * 2 },
  );
  // A competitor that throws must fail the test rather than hang it.
  await Promise.race([held.wait, competing]);

  let subjectSettled = false;
  const subjectRun = Promise.allSettled([subject()]).then(([result]) => {
    subjectSettled = true;
    return result!;
  });

  try {
    await untilAnUpdateIsWaiting(() => subjectSettled);
  } finally {
    released.open();
  }

  return { competitor: await competing, subject: await subjectRun };
};

/** The repositories over a transaction client, for the competitor's half of a race. */
const postRepositoryIn = (tx: PrismaClient) =>
  new PrismaPostRepository(tx as unknown as PostStore);
const commentRepositoryIn = (tx: PrismaClient) =>
  new PrismaCommentRepository(tx as unknown as CommentStore);

/** The fulfilled value of a settled subject, failing with its reason otherwise. */
const valueOf = <T>(outcome: PromiseSettledResult<T>): T => {
  if (outcome.status === "rejected") {
    throw outcome.reason;
  }
  return outcome.value;
};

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
      ...arriving.flatMap((actor) => [
        reply(actor, post.id),
        reply(actor, post.id),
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

  /** A visible post with one comment on it, through the service so the count moves. */
  const seedComment = async () => {
    const { post } = await seedThread();
    const commenter = await seedActor();
    const comment = await reply(commenter, post.id, "As first written.");
    return { post, commenter, comment: await storedComment(comment.id) };
  };

  it("refuses an author's edit queued behind a moderator's hide, and leaves the hidden comment as it was", async () => {
    const { commenter, comment } = await seedComment();

    const race = await raceBehindHeldWrite(
      (tx) => commentRepositoryIn(tx).hide(comment.id, firstHide),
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

  it("refuses an author's soft delete queued behind a moderator's hide, and leaves the count alone", async () => {
    // Already a raw `UPDATE` since SCRUM-772; pinned here in the same race so
    // the comment's author writes are covered as the post's are.
    const { post, commenter, comment } = await seedComment();

    const race = await raceBehindHeldWrite(
      (tx) => commentRepositoryIn(tx).hide(comment.id, firstHide),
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
  });

  it("reports one hide when a second is queued behind the first, and keeps the first hide's timestamp", async () => {
    const { comment } = await seedComment();

    const race = await raceBehindHeldWrite(
      (tx) => commentRepositoryIn(tx).hide(comment.id, firstHide),
      () => commentRepository().hide(comment.id, secondHide),
    );

    expect(race.competitor).toBe(true);
    expect(valueOf(race.subject)).toBe(false);
    expect((await storedComment(comment.id)).hiddenAt).toEqual(firstHide);
  });

  it("reports one restore when a second is queued behind the first", async () => {
    const { comment } = await seedComment();
    await prisma.communityComment.update({
      where: { id: comment.id },
      data: { hiddenAt: firstHide },
    });

    const race = await raceBehindHeldWrite(
      (tx) => commentRepositoryIn(tx).unhide(comment.id),
      () => commentRepository().unhide(comment.id),
    );

    expect(race.competitor).toBe(true);
    expect(valueOf(race.subject)).toBe(false);
    expect((await storedComment(comment.id)).hiddenAt).toBeNull();
  });
});
