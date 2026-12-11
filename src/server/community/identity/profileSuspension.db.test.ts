import type { CommunityProfile, PrismaClient } from "@prisma/client";
import { integrationPrisma } from "../../../testing/integrationDatabase";
import {
  NucarpoolHostAdapter,
  auditInTransaction,
  communityServicesFor,
} from "../../communityHost";
import type { Moderator } from "../actor";
import { prismaReviewTransactions, type ReviewStore } from "../composition";
import {
  PrismaCommentRepository,
  PrismaPostRepository,
  type CommentStore,
  type PostStore,
} from "../content/prismaContentRepositories";
import { ContentTargets } from "../content/targets";
import type { ReviewScope, ReviewTransactions } from "../moderation/ports";
import {
  PrismaReportRepository,
  type ReportStore,
} from "../moderation/prismaReportRepository";
import { ModerationService } from "../moderation/service";
import { seedProfile, seedUser } from "../testing/dbFixtures";
import { heldWriteRace, valueOf } from "../testing/heldWriteRace";
import {
  PrismaProfileRepository,
  PrismaProfileSuspensions,
  type ProfileStore,
  type ProfileSuspensionStore,
} from "./prismaProfileRepository";
import { asProfileReader } from "./service";

/**
 * Suspending a Community profile, against a real MySQL (SCRUM-786).
 *
 * `suspension.test.ts` covers the service against `FakeProfileRepository`,
 * which checks `suspendedAt` in the same synchronous step that writes it and
 * so cannot fail the guard. What a fake cannot model is the shape SCRUM-774
 * measured: under `relationMode = "prisma"` an `updateMany` reads matching ids
 * and then updates by id alone, so two moderators both "win". The forced races
 * here hold one suspension applied and uncommitted while the other queues
 * behind it, and a guard MySQL evaluates in the `UPDATE` itself is what makes
 * the second one report no change.
 *
 * The rest is the transaction and the audit row: a suspension through the
 * composed services writes `admin_audit_log` in the same transaction, and a
 * failed audit write leaves the profile as it was.
 *
 * **Needs a real MySQL** and runs only through `yarn test:db`.
 */

const prisma = integrationPrisma();

const raceBehindHeldWrite = heldWriteRace(prisma);

const suspensionsIn = (client: PrismaClient) =>
  new PrismaProfileSuspensions(client as unknown as ProfileSuspensionStore);

/** One request's services, composed as `createContext` composes them. */
const servicesForRequest = () => communityServicesFor(prisma, true);

const FIRST = new Date("2026-12-11T15:00:00.000Z");
const SECOND = new Date("2026-12-11T16:00:00.000Z");

const suspendedAtOf = async (profile: CommunityProfile) =>
  (
    await prisma.communityProfile.findUniqueOrThrow({
      where: { id: profile.id },
      select: { suspendedAt: true },
    })
  ).suspendedAt;

const seedMemberProfile = async () => {
  const user = await seedUser(prisma);
  return seedProfile(prisma, { userId: user.id });
};

/** A platform admin with a profile, which is what Community calls a moderator. */
const seedModerator = async (): Promise<Moderator> => {
  const user = await seedUser(prisma, { permission: "ADMIN" });
  const profile = await seedProfile(prisma, { userId: user.id });
  return {
    kind: "moderator",
    userId: user.id,
    profile: { id: profile.id, handle: profile.handle },
  };
};

/** An open report about `profile`'s user, filed by a third party. */
const seedReportAbout = async (profile: CommunityProfile) => {
  const reporter = await seedUser(prisma);
  const report = await prisma.communityReport.create({
    data: {
      reporterId: reporter.id,
      reportedUserId: profile.userId,
      targetType: "POST",
      targetId: "a-post-the-report-names",
      reason: "HARASSMENT",
      contentSnapshot: "snapshot",
    },
  });
  return report.id;
};

describe("PrismaProfileSuspensions", () => {
  it("suspends once: the second of two racing suspensions moves nothing and keeps the first timestamp", async () => {
    const profile = await seedMemberProfile();

    const race = await raceBehindHeldWrite(
      (tx) => suspensionsIn(tx).suspend(profile.id, FIRST),
      () => suspensionsIn(prisma).suspend(profile.id, SECOND),
    );

    expect(race.competitor).toBe(true);
    expect(valueOf(race.subject)).toBe(false);
    expect(await suspendedAtOf(profile)).toEqual(FIRST);
  });

  it("lifts once: the second of two racing lifts moves nothing", async () => {
    const profile = await seedMemberProfile();
    await suspensionsIn(prisma).suspend(profile.id, FIRST);

    const race = await raceBehindHeldWrite(
      (tx) => suspensionsIn(tx).lift(profile.id),
      () => suspensionsIn(prisma).lift(profile.id),
    );

    expect(race.competitor).toBe(true);
    expect(valueOf(race.subject)).toBe(false);
    expect(await suspendedAtOf(profile)).toBeNull();
  });

  it("reports false for a profile id that does not exist", async () => {
    await expect(
      suspensionsIn(prisma).suspend("no-such-profile", FIRST),
    ).resolves.toBe(false);
    await expect(suspensionsIn(prisma).lift("no-such-profile")).resolves.toBe(
      false,
    );
  });

  it("touches only the profile it names", async () => {
    const target = await seedMemberProfile();
    const bystander = await seedMemberProfile();

    await suspensionsIn(prisma).suspend(target.id, FIRST);

    expect(await suspendedAtOf(target)).toEqual(FIRST);
    expect(await suspendedAtOf(bystander)).toBeNull();
  });
});

describe("ModerationService.suspend over the composed services", () => {
  it("suspends the reported member, records it in admin_audit_log, and lifts it again", async () => {
    const moderator = await seedModerator();
    const profile = await seedMemberProfile();
    const reportId = await seedReportAbout(profile);

    await expect(
      servicesForRequest().moderation.suspend(moderator, { reportId }),
    ).resolves.toEqual({
      handle: profile.handle,
      suspended: true,
      changed: true,
    });
    expect(await suspendedAtOf(profile)).not.toBeNull();
    await expect(
      servicesForRequest().profiles.profileRef(profile.userId),
    ).resolves.toEqual({
      id: profile.id,
      handle: profile.handle,
      suspended: true,
    });

    await servicesForRequest().moderation.unsuspend(moderator, { reportId });
    expect(await suspendedAtOf(profile)).toBeNull();

    const entries = await prisma.adminAuditLog.findMany({
      where: { targetId: profile.id },
      // By action, not by time: the two rows can share a millisecond, and
      // "suspend" sorts before "unsuspend".
      orderBy: { action: "asc" },
      select: { actorId: true, action: true, metadata: true },
    });
    expect(
      entries.map((entry) => ({
        ...entry,
        metadata: JSON.parse(entry.metadata ?? "null"),
      })),
    ).toEqual([
      {
        actorId: moderator.userId,
        action: "community.moderation.suspend",
        metadata: { reportId, changed: true, selfFiled: false },
      },
      {
        actorId: moderator.userId,
        action: "community.moderation.unsuspend",
        metadata: { reportId, changed: true, selfFiled: false },
      },
    ]);
  });

  it("leaves the profile unsuspended when the audit write fails inside the transaction", async () => {
    const moderator = await seedModerator();
    const profile = await seedMemberProfile();
    const reportId = await seedReportAbout(profile);

    const real = prismaReviewTransactions(
      prisma as unknown as ReviewStore,
      auditInTransaction,
    );
    const failingAudit: ReviewTransactions = {
      run: (work) =>
        real.run((scope) =>
          work({
            ...scope,
            audit: {
              recordModeratorAction: async () => {
                throw new Error("audit insert failed");
              },
            },
          } satisfies ReviewScope),
        ),
    };
    const moderation = new ModerationService(
      new PrismaReportRepository(prisma as unknown as ReportStore),
      asProfileReader(
        new PrismaProfileRepository(prisma as unknown as ProfileStore),
      ),
      new ContentTargets(
        new PrismaPostRepository(prisma as unknown as PostStore),
        new PrismaCommentRepository(prisma as unknown as CommentStore),
      ),
      new NucarpoolHostAdapter(prisma),
      failingAudit,
    );

    await expect(moderation.suspend(moderator, { reportId })).rejects.toThrow(
      "audit insert failed",
    );
    expect(await suspendedAtOf(profile)).toBeNull();
    expect(
      await prisma.adminAuditLog.count({ where: { targetId: profile.id } }),
    ).toBe(0);
  });
});
