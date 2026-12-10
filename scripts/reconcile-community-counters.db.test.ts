import { integrationPrisma } from "../src/testing/integrationDatabase";
import {
  seedCategory,
  seedMember,
  seedPost,
} from "../src/server/community/testing/dbFixtures";
import {
  prismaCounterStore,
  reconcileCounters,
  type OrphanFinding,
} from "./reconcile-community-counters";

/**
 * The counter reconciliation script against real MySQL (SCRUM-789).
 *
 * The unit suite drives the run against an in-memory store. Only MySQL can
 * show that the `GROUP BY` counts what the write paths count, that the orphan
 * joins find a child whose parent was hard-deleted, and that the
 * compare-and-swap matches exactly when the row still holds what the plan
 * read. Above all, it shows that two `--apply` runs leave the table exactly
 * as one does.
 *
 * **Needs a real MySQL** and runs only through `yarn test:db`. Every table is
 * truncated before each test.
 */

const prisma = integrationPrisma();
const silent = () => {};
const at = new Date("2026-12-01T12:00:00.000Z");

const readPosts = () =>
  prisma.communityPost.findMany({
    select: { id: true, voteCount: true, commentCount: true },
    orderBy: { id: "asc" },
  });

const found = (findings: OrphanFinding[], name: string) =>
  findings.find((finding) => finding.check.name === name)?.orphans ?? [];

/**
 * Seeds, through Prisma, the shape the tests need:
 *
 *   - `drifted`: two votes and three comments, one live, one hidden, one
 *     deleted — so its true counts are 2 and 1 — with its counters set to 7
 *     and 3. 3 is what a count that ignored `hidden_at` would give.
 *   - `clean`: one vote and one live comment, counters correct.
 *   - an orphaned comment and vote, by hard-deleting their post with raw SQL,
 *     which is the only way one forms: nothing in the app hard-deletes a post.
 *   - an OPEN report on a missing comment, which is an orphan, and a resolved
 *     report on a missing post, which is not: a report outlives its target.
 */
const seedScenario = async () => {
  const category = await seedCategory(prisma);
  const { user: author } = await seedMember(prisma);
  const { user: voter } = await seedMember(prisma);

  const drifted = await seedPost(prisma, {
    authorId: author.id,
    categoryId: category.id,
    voteCount: 7,
    commentCount: 3,
  });
  const clean = await seedPost(prisma, {
    authorId: author.id,
    categoryId: category.id,
    voteCount: 1,
    commentCount: 1,
  });
  const doomed = await seedPost(prisma, {
    authorId: author.id,
    categoryId: category.id,
  });

  await prisma.communityPostVote.createMany({
    data: [
      { userId: author.id, postId: drifted.id },
      { userId: voter.id, postId: drifted.id },
      { userId: voter.id, postId: clean.id },
    ],
  });
  await prisma.communityComment.createMany({
    data: [
      { postId: drifted.id, authorId: voter.id, content: "live" },
      {
        postId: drifted.id,
        authorId: voter.id,
        content: "hidden",
        hiddenAt: at,
      },
      {
        postId: drifted.id,
        authorId: voter.id,
        content: "deleted",
        deletedAt: at,
      },
      { postId: clean.id, authorId: voter.id, content: "live" },
    ],
  });

  const orphanComment = await prisma.communityComment.create({
    data: { postId: doomed.id, authorId: voter.id, content: "orphan" },
  });
  const orphanVote = await prisma.communityPostVote.create({
    data: { userId: voter.id, postId: doomed.id },
  });
  await prisma.$executeRaw`DELETE FROM \`community_post\` WHERE \`id\` = ${doomed.id}`;

  const openReport = await prisma.communityReport.create({
    data: {
      reporterId: voter.id,
      reportedUserId: author.id,
      targetType: "COMMENT",
      targetId: "missing-comment",
      reason: "SPAM",
    },
  });
  await prisma.communityReport.create({
    data: {
      reporterId: voter.id,
      reportedUserId: author.id,
      targetType: "POST",
      targetId: "purged-post",
      reason: "SPAM",
      status: "REVIEWED",
    },
  });

  return { drifted, clean, doomed, orphanComment, orphanVote, openReport };
};

describe("reconciling against MySQL", () => {
  it("reports drift and orphans on a dry run and writes nothing", async () => {
    const scenario = await seedScenario();
    const before = await readPosts();

    const result = await reconcileCounters(
      prismaCounterStore(prisma),
      { apply: false, max: 500 },
      silent,
    );

    expect(result.drift).toEqual([
      {
        id: scenario.drifted.id,
        storedVotes: 7,
        storedComments: 3,
        actualVotes: 2,
        actualComments: 1,
        changed: ["voteCount", "commentCount"],
      },
    ]);
    expect(found(result.orphans, "comment without its post")).toEqual([
      {
        childId: scenario.orphanComment.id,
        missingParentId: scenario.doomed.id,
      },
    ]);
    expect(found(result.orphans, "vote without its post")).toEqual([
      { childId: scenario.orphanVote.id, missingParentId: scenario.doomed.id },
    ]);
    expect(found(result.orphans, "open report without its comment")).toEqual([
      { childId: scenario.openReport.id, missingParentId: "missing-comment" },
    ]);
    // The resolved report on a purged post is history, not an orphan.
    expect(found(result.orphans, "open report without its post")).toEqual([]);
    // Nothing else is orphaned.
    expect(
      result.orphans.reduce((total, f) => total + f.orphans.length, 0),
    ).toBe(3);

    expect(await readPosts()).toEqual(before);
  });

  it("corrects drift on --apply, idempotently, and leaves orphans alone", async () => {
    const scenario = await seedScenario();
    const store = prismaCounterStore(prisma);

    const first = await reconcileCounters(
      store,
      { apply: true, max: 500 },
      silent,
    );
    expect(first.corrected).toEqual([scenario.drifted.id]);
    expect(first.afterwards).toEqual([]);
    const afterFirst = await readPosts();
    expect(afterFirst).toEqual(
      [
        { id: scenario.drifted.id, voteCount: 2, commentCount: 1 },
        { id: scenario.clean.id, voteCount: 1, commentCount: 1 },
      ].sort((a, b) => (a.id < b.id ? -1 : 1)),
    );

    const second = await reconcileCounters(
      store,
      { apply: true, max: 500 },
      silent,
    );
    expect(second.drift).toEqual([]);
    expect(second.corrected).toEqual([]);
    expect(await readPosts()).toEqual(afterFirst);

    // Reported on every run, deleted by none.
    expect(
      await prisma.communityComment.count({
        where: { id: scenario.orphanComment.id },
      }),
    ).toBe(1);
    expect(found(second.orphans, "comment without its post")).toHaveLength(1);
  });
});

describe("the compare-and-swap", () => {
  const seedDrifted = async () => {
    const category = await seedCategory(prisma);
    const { user } = await seedMember(prisma);
    const post = await seedPost(prisma, {
      authorId: user.id,
      categoryId: category.id,
      voteCount: 4,
    });
    const store = prismaCounterStore(prisma);
    const [drift] = (
      await reconcileCounters(store, { apply: false, max: 500 }, silent)
    ).drift;
    return { post, user, store, drift };
  };

  it("refuses a post whose stored counter moved after the plan", async () => {
    const { post, store, drift } = await seedDrifted();
    await prisma.communityPost.update({
      where: { id: post.id },
      data: { voteCount: 5 },
    });

    expect(await store.correct(drift)).toBe(false);
    expect(
      (await prisma.communityPost.findUniqueOrThrow({ where: { id: post.id } }))
        .voteCount,
    ).toBe(5);
  });

  it("refuses a post whose true count moved after the plan", async () => {
    const { post, user, store, drift } = await seedDrifted();
    // A vote row written without its counter, as a path that forgot the rule
    // would write it.
    await prisma.communityPostVote.create({
      data: { userId: user.id, postId: post.id },
    });

    expect(await store.correct(drift)).toBe(false);
    expect(
      (await prisma.communityPost.findUniqueOrThrow({ where: { id: post.id } }))
        .voteCount,
    ).toBe(4);
  });

  it("writes a post that still holds what the plan read", async () => {
    const { post, store, drift } = await seedDrifted();

    expect(await store.correct(drift)).toBe(true);
    expect(
      (await prisma.communityPost.findUniqueOrThrow({ where: { id: post.id } }))
        .voteCount,
    ).toBe(0);
  });
});
