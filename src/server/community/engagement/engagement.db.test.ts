import type { CommunityPost, CommunityProfile, User } from "@prisma/client";
import { integrationPrisma } from "../../../testing/integrationDatabase";
import { communityServicesFor } from "../../communityHost";
import type { Member } from "../actor";
import {
  seedCategory,
  seedMember,
  seedPost,
  seedUser,
} from "../testing/dbFixtures";
import {
  PrismaSavedPostRepository,
  type SavedPostStore,
} from "./prismaSavedPostRepository";
import { PrismaVoteRepository, type VoteStore } from "./prismaVoteRepository";

/**
 * Votes and saves, against a real MySQL.
 *
 * Both are made idempotent by one thing: `@@unique([userId, postId])` on
 * `community_post_vote` and on `community_saved_post`. Neither repository
 * reads before it writes, so a double-clicked button is two inserts at the
 * index, and the loser's P2002 *is* the "already done" answer. A vote also
 * moves `community_post.vote_count` in the same transaction, with a relative
 * increment, and a decrement floored by `voteCount: { gt: 0 }` in an
 * `updateMany`.
 *
 * `service.test.ts` and `savedPostService.test.ts` cover the same rules
 * against fakes, which reproduce the index but not P2002, the row lock, or
 * what `relationMode = "prisma"` turns `deleteMany` and `updateMany` into.
 * Under that mode both read matching ids and then write by id (SCRUM-559,
 * SCRUM-565), which is the shape that let concurrent `updateMany` callers all
 * report `count: 1` elsewhere in this repository. This suite is what would
 * notice if a duplicate vote doubled the counter, if two unvotes both
 * decremented for one row, or if the floor stopped holding.
 *
 * Writes go through `communityServicesFor(prisma, true)`, built once per
 * simulated request as `createContext` builds it, so each call runs the real
 * visibility check and the real repository. Where the ticket's question is
 * what the repository *reported* (exactly one `"inserted"`, exactly one
 * `"removed"`), the race is run again one layer down, because the services
 * deliberately flatten those outcomes into the same success.
 *
 * As in `prismaProfileRepository.db.test.ts`, no barrier forces the
 * interleaving: one `Promise.all` starts every racer before any can finish.
 * If the pool happened to serialise them, the invariants asserted here would
 * still have to hold. That is the property under test.
 *
 * **Needs a real MySQL** and runs only through `yarn test:db`.
 */

const prisma = integrationPrisma();

const RACERS = 8;

/** One request's services, composed as `createContext` composes them. */
const servicesForRequest = () => communityServicesFor(prisma, true);

/** The repositories as `createCommunityServices` builds them, without the services' translation. */
const voteRepository = () =>
  new PrismaVoteRepository(prisma as unknown as VoteStore);
const savedPostRepository = () =>
  new PrismaSavedPostRepository(prisma as unknown as SavedPostStore);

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

/** A visible post by a third party, so no voter is voting on their own post. */
const seedTargetPost = async (
  overrides: Partial<Pick<CommunityPost, "voteCount">> = {},
): Promise<CommunityPost> => {
  const author = await seedUser(prisma);
  const category = await seedCategory(prisma);
  return seedPost(prisma, {
    authorId: author.id,
    categoryId: category.id,
    ...overrides,
  });
};

const storedVoteCount = async (postId: string): Promise<number> =>
  (
    await prisma.communityPost.findUniqueOrThrow({
      where: { id: postId },
      select: { voteCount: true },
    })
  ).voteCount;

const voteRows = (postId: string) =>
  prisma.communityPostVote.count({ where: { postId } });

const saveRows = (postId: string) =>
  prisma.communitySavedPost.count({ where: { postId } });

/** Count each outcome a set of repository calls reported. */
const tally = <T extends string>(outcomes: readonly T[]) =>
  outcomes.reduce<Partial<Record<T, number>>>(
    (counts, outcome) => ({ ...counts, [outcome]: (counts[outcome] ?? 0) + 1 }),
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

describe("identical votes from one user", () => {
  it("leaves one row and a count of one when eight votes arrive at once, and none of them errors", async () => {
    const post = await seedTargetPost();
    const actor = await seedActor();

    const { fulfilled, rejected } = await settle(
      Array.from({ length: RACERS }, () =>
        servicesForRequest().votes.vote(actor, post.id),
      ),
    );

    // A raw PrismaClientKnownRequestError here means a loser's P2002 escaped
    // the repository and reached the caller as a fault.
    expect(rejected).toEqual([]);
    expect(fulfilled).toHaveLength(RACERS);
    for (const result of fulfilled) {
      expect(result).toMatchObject({ postId: post.id, viewerHasVoted: true });
      expect(result.voteCount).toBe(1);
    }

    expect(await voteRows(post.id)).toBe(1);
    expect(await storedVoteCount(post.id)).toBe(1);
  });

  it("reports exactly one insert at the repository, and every loser as already voted", async () => {
    // The same race one layer down. The service turns both outcomes into the
    // same success, so only here can a P2002 that was swallowed as the wrong
    // outcome, or an insert that skipped the index, be told apart.
    const post = await seedTargetPost();
    const { user } = await seedMember(prisma);
    const repository = voteRepository();

    const outcomes = await Promise.all(
      Array.from({ length: RACERS }, () =>
        repository.insert({
          userId: user.id,
          postId: post.id,
          dateCreated: new Date(),
        }),
      ),
    );

    expect(tally(outcomes)).toEqual({
      inserted: 1,
      "already-voted": RACERS - 1,
    });
    expect(await voteRows(post.id)).toBe(1);
    expect(await storedVoteCount(post.id)).toBe(1);
  });
});

describe("votes from different users", () => {
  it("counts every one of eight concurrent voters, so the increment is relative", async () => {
    // An absolute write (`voteCount = read + 1`) would lose updates here and
    // land below eight. A relative `increment` under the post's row lock
    // cannot.
    const post = await seedTargetPost();
    const actors = await Promise.all(
      Array.from({ length: RACERS }, () => seedActor()),
    );

    const { fulfilled, rejected } = await settle(
      actors.map((actor) => servicesForRequest().votes.vote(actor, post.id)),
    );

    expect(rejected).toEqual([]);
    expect(fulfilled).toHaveLength(RACERS);
    expect(await voteRows(post.id)).toBe(RACERS);
    expect(await storedVoteCount(post.id)).toBe(RACERS);
  });
});

describe("unvotes", () => {
  it("decrements once when one user's vote is unvoted eight times at once", async () => {
    const post = await seedTargetPost();
    const actor = await seedActor();
    await servicesForRequest().votes.vote(actor, post.id);
    expect(await storedVoteCount(post.id)).toBe(1);

    const { fulfilled, rejected } = await settle(
      Array.from({ length: RACERS }, () =>
        servicesForRequest().votes.unvote(actor, post.id),
      ),
    );

    expect(rejected).toEqual([]);
    for (const result of fulfilled) {
      expect(result).toMatchObject({ postId: post.id, viewerHasVoted: false });
      expect(result.voteCount).toBe(0);
    }
    expect(await voteRows(post.id)).toBe(0);
    expect(await storedVoteCount(post.id)).toBe(0);
  });

  it("reports exactly one removal at the repository when one vote is unvoted eight times at once", async () => {
    // The decrement keys off `deleteMany`'s count. If that count were the
    // number of ids read rather than rows deleted, every racer would see the
    // row, report `"removed"` and decrement. A second post, voted on and left
    // alone, shows nothing leaks outside the target row.
    const post = await seedTargetPost();
    const bystander = await seedTargetPost();
    const { user } = await seedMember(prisma);
    const repository = voteRepository();
    for (const target of [post, bystander]) {
      await repository.insert({
        userId: user.id,
        postId: target.id,
        dateCreated: new Date(),
      });
    }

    const outcomes = await Promise.all(
      Array.from({ length: RACERS }, () =>
        repository.remove({ userId: user.id, postId: post.id }),
      ),
    );

    expect(tally(outcomes)).toEqual({
      removed: 1,
      "not-voted": RACERS - 1,
    });
    expect(await voteRows(post.id)).toBe(0);
    expect(await storedVoteCount(post.id)).toBe(0);
    expect(await voteRows(bystander.id)).toBe(1);
    expect(await storedVoteCount(bystander.id)).toBe(1);
  });

  it("brings the count to zero when eight voters all unvote at once", async () => {
    const post = await seedTargetPost();
    const actors = await Promise.all(
      Array.from({ length: RACERS }, () => seedActor()),
    );
    for (const actor of actors) {
      await servicesForRequest().votes.vote(actor, post.id);
    }
    expect(await storedVoteCount(post.id)).toBe(RACERS);

    const { fulfilled, rejected } = await settle(
      actors.map((actor) => servicesForRequest().votes.unvote(actor, post.id)),
    );

    expect(rejected).toEqual([]);
    for (const result of fulfilled) {
      expect(result.voteCount).toBeGreaterThanOrEqual(0);
    }
    expect(await voteRows(post.id)).toBe(0);
    expect(await storedVoteCount(post.id)).toBe(0);
  });

  it.each([
    ["deleted", { deletedAt: new Date() }],
    ["hidden", { hiddenAt: new Date() }],
  ])(
    "still removes the vote at the repository when the post was %s after the visibility check",
    async (_state, death) => {
      // The service refuses an unvote on a post that is already dead. This
      // is the case that check cannot see: the post dies between the check
      // and `remove`. `remove` takes the post's row lock first, for lock
      // order (SCRUM-776), but deliberately not the liveness-checking lock
      // `insert` uses: withdrawing a vote adds nothing to a dead post, so
      // the user's intent is honoured rather than refused.
      const post = await seedTargetPost();
      const { user } = await seedMember(prisma);
      const repository = voteRepository();
      await repository.insert({
        userId: user.id,
        postId: post.id,
        dateCreated: new Date(),
      });
      await prisma.communityPost.update({
        where: { id: post.id },
        data: death,
      });

      expect(
        await repository.remove({ userId: user.id, postId: post.id }),
      ).toBe("removed");
      expect(await voteRows(post.id)).toBe(0);
      expect(await storedVoteCount(post.id)).toBe(0);
    },
  );
});

describe("votes and unvotes racing", () => {
  const ROUNDS = 5;

  it("keeps the count equal to one user's rows while their votes and unvotes interleave", async () => {
    // Several rounds, because which side wins each one is up to the
    // scheduler. Whatever it decides, the counter has to agree with the row.
    //
    // **This race used to deadlock (SCRUM-771, fixed by SCRUM-776).** `insert`
    // locked the post (`FOR UPDATE`) and then needed the vote's unique-key
    // entry; `remove` deleted that entry and then needed the post row for its
    // decrement. The opposite order deadlocked on every run from round 1, and
    // InnoDB rolled one side back as P2034 or P2010/1213. `remove` now takes
    // the post lock first, as `insert` does, so the two queue instead, and no
    // racer may fail at all.
    const post = await seedTargetPost();
    const actor = await seedActor();

    for (let round = 0; round < ROUNDS; round += 1) {
      const { fulfilled, rejected } = await settle(
        Array.from({ length: RACERS }, (_, i) =>
          i % 2 === 0
            ? servicesForRequest().votes.vote(actor, post.id)
            : servicesForRequest().votes.unvote(actor, post.id),
        ),
      );

      expect({ round, rejected }).toEqual({ round, rejected: [] });
      for (const result of fulfilled) {
        expect(result.voteCount).toBeGreaterThanOrEqual(0);
        expect(result.voteCount).toBeLessThanOrEqual(1);
      }

      const rows = await voteRows(post.id);
      expect(rows).toBeLessThanOrEqual(1);
      expect({ round, voteCount: await storedVoteCount(post.id) }).toEqual({
        round,
        voteCount: rows,
      });
    }
  });

  it("keeps the count equal to the rows while many users vote and unvote at once", async () => {
    // Half the voters start with a vote and unvote; the other half start
    // without one and vote, each of them twice. Both sides take the post
    // lock before they touch the counter (SCRUM-776), so this is where a
    // relative update meeting a stale read would show if either stopped.
    const post = await seedTargetPost();
    const actors = await Promise.all(
      Array.from({ length: RACERS }, () => seedActor()),
    );
    const leaving = actors.slice(0, RACERS / 2);
    const arriving = actors.slice(RACERS / 2);
    for (const actor of leaving) {
      await servicesForRequest().votes.vote(actor, post.id);
    }

    for (let round = 0; round < ROUNDS; round += 1) {
      const [from, to] =
        round % 2 === 0 ? [leaving, arriving] : [arriving, leaving];
      const { fulfilled, rejected } = await settle([
        ...from.flatMap((actor) => [
          servicesForRequest().votes.unvote(actor, post.id),
          servicesForRequest().votes.unvote(actor, post.id),
        ]),
        ...to.flatMap((actor) => [
          servicesForRequest().votes.vote(actor, post.id),
          servicesForRequest().votes.vote(actor, post.id),
        ]),
      ]);

      expect({ round, rejected }).toEqual({ round, rejected: [] });
      for (const result of fulfilled) {
        expect(result.voteCount).toBeGreaterThanOrEqual(0);
      }
      expect({
        round,
        rows: await voteRows(post.id),
        voteCount: await storedVoteCount(post.id),
      }).toEqual({ round, rows: RACERS / 2, voteCount: RACERS / 2 });
    }
  });
});

describe("the decrement floor", () => {
  it("never takes a drifted count below zero when more votes are removed than it shows", async () => {
    // `voteCount` is advisory and the schema admits it can drift. Here it
    // reads 1 while three rows exist, which is the only state in which the
    // `voteCount: { gt: 0 }` guard has anything to refuse. All three removals
    // are genuine (each deletes its own row), so all three try to decrement.
    // If the guard were checked against ids read before the first decrement
    // committed, rather than at write time, the count would end at -2.
    const post = await seedTargetPost({ voteCount: 1 });
    const actors = await Promise.all(
      Array.from({ length: 3 }, () => seedActor()),
    );
    await prisma.communityPostVote.createMany({
      data: actors.map((actor) => ({ userId: actor.userId, postId: post.id })),
    });

    const outcomes = await Promise.all(
      actors.map((actor) =>
        voteRepository().remove({ userId: actor.userId, postId: post.id }),
      ),
    );

    expect(tally(outcomes)).toEqual({ removed: 3 });
    expect(await voteRows(post.id)).toBe(0);
    expect(await storedVoteCount(post.id)).toBe(0);
  });
});

describe("identical saves from one user", () => {
  it("leaves one row when eight saves arrive at once, and none of them errors", async () => {
    const post = await seedTargetPost();
    const actor = await seedActor();

    const { fulfilled, rejected } = await settle(
      Array.from({ length: RACERS }, () =>
        servicesForRequest().saved.save(actor, post.id),
      ),
    );

    expect(rejected).toEqual([]);
    expect(fulfilled).toEqual(
      Array.from({ length: RACERS }, () => ({
        postId: post.id,
        viewerHasSaved: true,
      })),
    );
    expect(await saveRows(post.id)).toBe(1);
  });

  it("reports exactly one insert at the repository, and every loser as already saved", async () => {
    const post = await seedTargetPost();
    const { user } = await seedMember(prisma);
    const repository = savedPostRepository();

    const outcomes = await Promise.all(
      Array.from({ length: RACERS }, () =>
        repository.insert({
          userId: user.id,
          postId: post.id,
          dateCreated: new Date(),
        }),
      ),
    );

    expect(tally(outcomes)).toEqual({
      inserted: 1,
      "already-saved": RACERS - 1,
    });
    expect(await saveRows(post.id)).toBe(1);
  });
});

describe("identical unsaves from one user", () => {
  it("leaves no row when eight unsaves arrive at once, and none of them errors", async () => {
    const post = await seedTargetPost();
    const actor = await seedActor();
    await servicesForRequest().saved.save(actor, post.id);

    const { fulfilled, rejected } = await settle(
      Array.from({ length: RACERS }, () =>
        servicesForRequest().saved.unsave(actor, post.id),
      ),
    );

    expect(rejected).toEqual([]);
    expect(fulfilled).toHaveLength(RACERS);
    expect(await saveRows(post.id)).toBe(0);
  });

  it("reports exactly one removal at the repository", async () => {
    // No transaction wraps this `deleteMany`, so the count it returns is the
    // whole signal. Under `relationMode = "prisma"` that count has to be rows
    // deleted, not ids read, or every racer would claim the removal.
    const post = await seedTargetPost();
    const { user } = await seedMember(prisma);
    const repository = savedPostRepository();
    await repository.insert({
      userId: user.id,
      postId: post.id,
      dateCreated: new Date(),
    });

    const outcomes = await Promise.all(
      Array.from({ length: RACERS }, () =>
        repository.remove({ userId: user.id, postId: post.id }),
      ),
    );

    expect(tally(outcomes)).toEqual({
      removed: 1,
      "not-saved": RACERS - 1,
    });
    expect(await saveRows(post.id)).toBe(0);
  });
});
