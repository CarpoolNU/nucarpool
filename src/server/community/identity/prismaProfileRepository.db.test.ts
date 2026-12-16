import {
  CommunityBudgetAction,
  CommunityReportReason,
  CommunityTargetType,
} from "@prisma/client";
import {
  discoverTables,
  integrationPrisma,
  resetIntegrationDatabase,
} from "../../../testing/integrationDatabase";
import { communityServicesFor } from "../../communityHost";
import type { CommunityActor } from "../actor";
import { HandleTakenError, ProfileExistsError } from "../shared/errors";
import {
  seedCategory,
  seedMember,
  seedPost,
  seedUser,
} from "../testing/dbFixtures";
import { UniqueViolation } from "./ports";
import { PrismaProfileRepository } from "./prismaProfileRepository";

/**
 * Claiming a handle, against a real MySQL.
 *
 * Two users claiming one handle at the same moment are kept apart by exactly
 * one thing: the unique index on `community_profile.handle_normalized`. For a
 * pseudonym, the loser is refused as taken. For a first name, the loser
 * renumbers and claims the next free form of it (SCRUM-867).
 * `PrismaProfileRepository.insert` deliberately does not read first, so the
 * index is the only arbiter, and the loser's refusal depends on the repository
 * reading Prisma's P2002 `meta.target` correctly. `service.test.ts` covers the
 * same rules against `FakeProfileRepository`, which reproduces the indexes but
 * not P2002 or what MySQL puts in its target. This suite is the one that would
 * notice if either changed.
 *
 * Claims go through `communityServicesFor(prisma, true)`, the same composition
 * every request builds, built once per simulated request because the host
 * adapter's memos are request-scoped. So each claim runs the real
 * `NucarpoolHostAdapter` standing check and the real repository.
 *
 * As in `groupSeatRace.db.test.ts`, no barrier is needed to force the
 * interleaving. Every claim reads its standing and then inserts, and a single
 * `Promise.all` starts all of them before any can finish. Even if the pool
 * happened to serialise the inserts, the outcome asserted here is the same,
 * because the index decides it either way. That is the property under test.
 *
 * **Needs a real MySQL** and runs only through `yarn test:db`.
 */

const prisma = integrationPrisma();

/** One request's profile service, composed as `createContext` composes it. */
const profilesForRequest = () => communityServicesFor(prisma, true).profiles;

/** A signed-in user with no handle yet, as `resolveActor` would build one. */
const studentActor = (userId: string): CommunityActor => ({
  kind: "student",
  userId,
});

const profileRows = () =>
  prisma.communityProfile.findMany({ orderBy: { dateCreated: "asc" } });

const pseudonym = (handle: string) => ({ kind: "pseudonym" as const, handle });
const FIRST_NAME = { kind: "firstName" as const };

const settle = <T>(claims: Promise<T>[]) =>
  Promise.allSettled(claims).then((results) => ({
    fulfilled: results.filter(
      (r): r is PromiseFulfilledResult<Awaited<T>> => r.status === "fulfilled",
    ),
    rejected: results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    ),
  }));

describe("concurrent claims for one handle", () => {
  const CLAIMANTS = 8;

  it("lets exactly one of eight users take a handle, and refuses the rest as taken", async () => {
    const users = await Promise.all(
      Array.from({ length: CLAIMANTS }, () => seedUser(prisma)),
    );

    const { fulfilled, rejected } = await settle(
      users.map((user) =>
        profilesForRequest().create(
          studentActor(user.id),
          pseudonym("QuietHusky42"),
        ),
      ),
    );

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(CLAIMANTS - 1);

    // Every loser lost to the handle index and was told so. A raw Prisma
    // error here means P2002 went unmapped. `ProfileExistsError` means the
    // target was read as the user index, which would tell someone with no
    // handle that they already have one.
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(HandleTakenError);
    }

    const rows = await profileRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      handle: "QuietHusky42",
      handleNormalized: "quiethusky42",
    });
    expect(users.map((u) => u.id)).toContain(rows[0].userId);
  });

  it("maps the loser's P2002 to the handle index at the repository itself", async () => {
    // The same race one layer down, without the service's translation, so a
    // failure here points at `uniqueViolationField` and not at `ProfileService`.
    const users = await Promise.all(
      Array.from({ length: CLAIMANTS }, () => seedUser(prisma)),
    );
    const repository = new PrismaProfileRepository(prisma);

    const { fulfilled, rejected } = await settle(
      users.map((user) =>
        repository.insert({
          userId: user.id,
          handle: "husky",
          handleNormalized: "husky",
          dateCreated: new Date(),
        }),
      ),
    );

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(CLAIMANTS - 1);
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(UniqueViolation);
      expect((r.reason as UniqueViolation).field).toBe("handleNormalized");
    }
    expect(await prisma.communityProfile.count()).toBe(1);
  });
});

describe("concurrent first-name claims for one first name", () => {
  it("gives both of two students named Jonathan a handle, with distinct numbers", async () => {
    const users = await Promise.all([
      seedUser(prisma, { preferredName: "Jonathan" }),
      seedUser(prisma, { preferredName: "", name: "Jonathan Smith" }),
    ]);

    const { fulfilled, rejected } = await settle(
      users.map((user) =>
        profilesForRequest().create(studentActor(user.id), FIRST_NAME),
      ),
    );

    expect(rejected).toEqual([]);
    expect(fulfilled.map((r) => r.value.handle).sort()).toEqual([
      "Jonathan",
      "Jonathan2",
    ]);
    const rows = await profileRows();
    expect(rows.map((row) => row.userId).sort()).toEqual(
      users.map((user) => user.id).sort(),
    );
  });

  it("numbers four racing claimants one to four, with no refusal", async () => {
    // Each loss on the index means another claimant won a number, so the last
    // of four loses at most three times: inside the service's five attempts.
    const users = await Promise.all(
      Array.from({ length: 4 }, () =>
        seedUser(prisma, { preferredName: "Avery" }),
      ),
    );

    const { fulfilled, rejected } = await settle(
      users.map((user) =>
        profilesForRequest().create(studentActor(user.id), FIRST_NAME),
      ),
    );

    expect(rejected).toEqual([]);
    expect(fulfilled.map((r) => r.value.handle).sort()).toEqual([
      "Avery",
      "Avery2",
      "Avery3",
      "Avery4",
    ]);
  });
});

describe("handles that differ only in casing", () => {
  it("refuses a pseudonym already held in another casing, as taken", async () => {
    // A handle claimed through the old free-text gate, before SCRUM-867, can
    // be a pseudonym in lowercase. The index compares normalized forms, so the
    // generated spelling collides with it rather than becoming a lookalike.
    const [first, second] = await Promise.all([
      seedUser(prisma),
      seedUser(prisma),
    ]);
    await new PrismaProfileRepository(prisma).insert({
      userId: first.id,
      handle: "quiethusky42",
      handleNormalized: "quiethusky42",
      dateCreated: new Date(),
    });

    await expect(
      profilesForRequest().create(
        studentActor(second.id),
        pseudonym("QuietHusky42"),
      ),
    ).rejects.toBeInstanceOf(HandleTakenError);
    expect(await prisma.communityProfile.count()).toBe(1);
  });

  it("numbers a first name past a holder in another casing", async () => {
    const [first, second] = await Promise.all([
      seedUser(prisma),
      seedUser(prisma, { preferredName: "Jonathan" }),
    ]);
    await new PrismaProfileRepository(prisma).insert({
      userId: first.id,
      handle: "JONATHAN",
      handleNormalized: "jonathan",
      dateCreated: new Date(),
    });

    await expect(
      profilesForRequest().create(studentActor(second.id), FIRST_NAME),
    ).resolves.toMatchObject({ handle: "Jonathan2" });
  });
});

describe("findTakenHandles", () => {
  it("answers which of the normalized handles are held, from one read", async () => {
    const user = await seedUser(prisma);
    const repository = new PrismaProfileRepository(prisma);
    await repository.insert({
      userId: user.id,
      handle: "Jonathan",
      handleNormalized: "jonathan",
      dateCreated: new Date(),
    });

    await expect(
      repository.findTakenHandles(["jonathan", "jonathan2"]),
    ).resolves.toEqual(new Set(["jonathan"]));
    await expect(repository.findTakenHandles([])).resolves.toEqual(new Set());
  });
});

describe("one user claiming twice", () => {
  it("keeps one row when the same claim is submitted twice at once", async () => {
    // A double-clicked submit. Both requests resolve the actor before either
    // has inserted, so both arrive as a `student` and both reach the insert.
    // The loser must be told they already have a handle. Being told their
    // own handle is taken by someone else would be a stray error.
    const user = await seedUser(prisma);

    const { fulfilled, rejected } = await settle([
      profilesForRequest().create(
        studentActor(user.id),
        pseudonym("QuietHusky42"),
      ),
      profilesForRequest().create(
        studentActor(user.id),
        pseudonym("QuietHusky42"),
      ),
    ]);

    expect(fulfilled).toHaveLength(1);
    expect(fulfilled[0].value).toMatchObject({ handle: "QuietHusky42" });
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(ProfileExistsError);

    const rows = await profileRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].userId).toBe(user.id);
  });

  it("keeps one row when the two submits name different handles", async () => {
    // Only the user index can refuse this one, so it pins the other branch of
    // the target mapping. It also pins that a first-name claim does not
    // mistake that refusal for a lost race and renumber.
    const user = await seedUser(prisma, { preferredName: "Jonathan" });

    const { fulfilled, rejected } = await settle([
      profilesForRequest().create(studentActor(user.id), FIRST_NAME),
      profilesForRequest().create(
        studentActor(user.id),
        pseudonym("SwiftOtter17"),
      ),
    ]);

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(ProfileExistsError);
    expect(await prisma.communityProfile.count()).toBe(1);
  });
});

describe("the harness empties Community's tables", () => {
  // Named by hand, so a ninth table makes this list stale rather than silently
  // passing. `discoverTables` is what truncation actually runs over.
  const COMMUNITY_TABLES = [
    "community_action_budget",
    "community_category",
    "community_comment",
    "community_post",
    "community_post_vote",
    "community_profile",
    "community_report",
    "community_saved_post",
  ];

  /** `COUNT(*)` by table name, since the list above is of tables, not models. */
  const countRows = async (table: string): Promise<number> => {
    const rows = await prisma.$queryRawUnsafe<{ count: bigint | number }[]>(
      `SELECT COUNT(*) AS count FROM \`${table}\``,
    );
    return Number(rows[0].count);
  };

  it("discovers all eight of them and nothing else prefixed community_", async () => {
    const discovered = (await discoverTables(prisma)).filter((t) =>
      t.startsWith("community_"),
    );
    expect(discovered.sort()).toEqual(COMMUNITY_TABLES);
  });

  it("truncates every one of them between tests", async () => {
    // One row in each, through the shared fixtures where they exist.
    const { user: author } = await seedMember(prisma);
    const { user: reader } = await seedMember(prisma);
    const category = await seedCategory(prisma);
    const post = await seedPost(prisma, {
      authorId: author.id,
      categoryId: category.id,
    });
    await prisma.communityComment.create({
      data: { postId: post.id, authorId: reader.id, content: "A comment." },
    });
    await prisma.communityPostVote.create({
      data: { userId: reader.id, postId: post.id },
    });
    await prisma.communitySavedPost.create({
      data: { userId: reader.id, postId: post.id },
    });
    await prisma.communityReport.create({
      data: {
        reporterId: reader.id,
        reportedUserId: author.id,
        targetType: CommunityTargetType.POST,
        targetId: post.id,
        reason: CommunityReportReason.SPAM,
      },
    });
    await prisma.communityActionBudget.create({
      data: {
        userId: reader.id,
        action: CommunityBudgetAction.POST_CREATE,
        windowStart: new Date("2026-12-01T00:00:00.000Z"),
        count: 1,
      },
    });

    // The table name rides along in each assertion so a failure names it.
    for (const table of COMMUNITY_TABLES) {
      expect({ table, empty: (await countRows(table)) === 0 }).toEqual({
        table,
        empty: false,
      });
    }

    await resetIntegrationDatabase();

    for (const table of COMMUNITY_TABLES) {
      expect({ table, empty: (await countRows(table)) === 0 }).toEqual({
        table,
        empty: true,
      });
    }
  });
});
