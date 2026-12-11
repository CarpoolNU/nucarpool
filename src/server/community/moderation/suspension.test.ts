import type { CommunityActor, Member, Moderator } from "../actor";
import { ContentTargets } from "../content/targets";
import { FakeCommunityHost } from "../host/fakeHost";
import { asProfileReader, ProfileService } from "../identity/service";
import {
  ContentUnavailableError,
  NotEligibleError,
  NotModeratorError,
} from "../shared/errors";
import { FakeCommentRepository } from "../testing/fakeCommentRepository";
import { FakePostRepository } from "../testing/fakeContentRepositories";
import { FakeProfileRepository } from "../testing/fakeProfileRepository";
import { FakeReportRepository } from "../testing/fakeReportRepository";
import { FakeReviewTransactions } from "../testing/fakeReviewTransactions";
import type { ReviewScope } from "./ports";
import { ModerationService } from "./service";

/**
 * `ModerationService.suspend` and `.unsuspend` (SCRUM-786): a moderator stops
 * the member a report is about from writing, and lets them write again.
 */

const AUTHOR: Member = {
  kind: "member",
  userId: "user-author",
  profile: { id: "unused", handle: "GarageGuru" },
};
const REPORTER: Member = {
  kind: "member",
  userId: "user-reporter",
  profile: { id: "unused", handle: "Reporter" },
};
const MODERATOR: Moderator = {
  kind: "moderator",
  userId: "mod-1",
  profile: { id: "unused", handle: "Mod1" },
};
const STUDENT: CommunityActor = { kind: "student", userId: "user-student" };

const NOW = new Date("2026-12-11T15:00:00.000Z");

const build = async (wrap?: (scope: ReviewScope) => ReviewScope) => {
  const posts = new FakePostRepository();
  const comments = new FakeCommentRepository(posts);
  const reports = new FakeReportRepository();
  const profiles = new FakeProfileRepository();
  const host = new FakeCommunityHost(NOW);

  const authorProfile = await profiles.insert({
    userId: AUTHOR.userId,
    handle: "GarageGuru",
    handleNormalized: "garageguru",
    dateCreated: new Date("2026-01-01T00:00:00.000Z"),
  });
  const moderatorProfile = await profiles.insert({
    userId: MODERATOR.userId,
    handle: "Mod1",
    handleNormalized: "mod1",
    dateCreated: new Date("2026-01-01T00:00:00.000Z"),
  });

  /** A report about `reportedUserId`, filed by `reporterId`. */
  const file = async (reportedUserId: string, reporterId: string) => {
    await reports.upsert({
      reporterId,
      reportedUserId,
      targetType: "POST",
      targetId: `post-by-${reportedUserId}-from-${reporterId}`,
      reason: "HARASSMENT",
      message: null,
      contentSnapshot: "snapshot",
      dateCreated: new Date("2026-12-01T00:00:00.000Z"),
    });
    return reports.rows.at(-1)!.id;
  };

  const service = new ModerationService(
    reports,
    asProfileReader(profiles),
    new ContentTargets(posts, comments),
    host,
    new FakeReviewTransactions(
      { reports, posts, comments, host, profiles },
      wrap,
    ),
  );

  return {
    service,
    profiles,
    host,
    file,
    authorProfile,
    moderatorProfile,
    reportId: await file(AUTHOR.userId, REPORTER.userId),
  };
};

describe("ModerationService.suspend", () => {
  it.each([
    ["a member", REPORTER],
    ["a student", STUDENT],
  ])("refuses %s and writes nothing", async (_label, actor) => {
    const { service, authorProfile, host, reportId } = await build();

    await expect(service.suspend(actor, { reportId })).rejects.toBeInstanceOf(
      NotModeratorError,
    );
    expect(authorProfile.suspendedAt).toBeNull();
    expect(host.auditEntries).toEqual([]);
  });

  it("suspends the reported member and records it in the audit log", async () => {
    const { service, authorProfile, host, reportId } = await build();

    await expect(service.suspend(MODERATOR, { reportId })).resolves.toEqual({
      handle: "GarageGuru",
      suspended: true,
      changed: true,
    });

    expect(authorProfile.suspendedAt).toEqual(NOW);
    expect(host.auditEntries).toEqual([
      {
        moderatorId: MODERATOR.userId,
        action: "community.moderation.suspend",
        targetId: authorProfile.id,
        metadata: { reportId, changed: true, selfFiled: false },
      },
    ]);
  });

  it("makes the member's next actor `suspended`", async () => {
    const { service, profiles, reportId } = await build();
    const profileService = new ProfileService(
      profiles,
      new FakeCommunityHost(),
    );

    await expect(
      profileService.profileRef(AUTHOR.userId),
    ).resolves.toMatchObject({ suspended: false });

    await service.suspend(MODERATOR, { reportId });

    await expect(
      profileService.profileRef(AUTHOR.userId),
    ).resolves.toMatchObject({ suspended: true });
  });

  it("reports no change for a profile already suspended, keeps the first timestamp, and still records the attempt", async () => {
    const { service, authorProfile, host, reportId } = await build();

    await service.suspend(MODERATOR, { reportId });
    host.setNow(new Date("2026-12-12T09:00:00.000Z"));

    await expect(service.suspend(MODERATOR, { reportId })).resolves.toEqual({
      handle: "GarageGuru",
      suspended: true,
      changed: false,
    });
    expect(authorProfile.suspendedAt).toEqual(NOW);
    expect(host.auditEntries.map((entry) => entry.metadata)).toEqual([
      { reportId, changed: true, selfFiled: false },
      { reportId, changed: false, selfFiled: false },
    ]);
  });

  it("refuses an unknown report as unavailable, and records nothing", async () => {
    const { service, host } = await build();

    await expect(
      service.suspend(MODERATOR, { reportId: "no-such-report" }),
    ).rejects.toBeInstanceOf(ContentUnavailableError);
    expect(host.auditEntries).toEqual([]);
  });

  it("refuses a report whose subject has no profile", async () => {
    const { service, file, host } = await build();
    const orphan = await file("user-without-profile", REPORTER.userId);

    await expect(
      service.suspend(MODERATOR, { reportId: orphan }),
    ).rejects.toBeInstanceOf(ContentUnavailableError);
    expect(host.auditEntries).toEqual([]);
  });

  /*
   * A suspended moderator does not moderate, so nobody inside Community could
   * lift it.
   */
  it("refuses a moderator suspending themselves, before anything is written", async () => {
    const { service, file, moderatorProfile, host } = await build();
    const aboutTheModerator = await file(MODERATOR.userId, REPORTER.userId);

    const attempt = service.suspend(MODERATOR, {
      reportId: aboutTheModerator,
    });
    await expect(attempt).rejects.toBeInstanceOf(NotEligibleError);
    await expect(attempt).rejects.toThrow(
      "You can't suspend your own account.",
    );
    expect(moderatorProfile.suspendedAt).toBeNull();
    expect(host.auditEntries).toEqual([]);
  });

  it("marks a suspension made on the moderator's own report as self-filed", async () => {
    const { service, file, host } = await build();
    const ownReport = await file(AUTHOR.userId, MODERATOR.userId);

    await service.suspend(MODERATOR, { reportId: ownReport });

    expect(host.auditEntries[0]?.metadata).toEqual({
      reportId: ownReport,
      changed: true,
      selfFiled: true,
    });
  });

  /*
   * The change and its audit entry are one transaction: a failed audit write
   * must not leave a suspension nobody can account for.
   */
  it("rolls the suspension back when its audit entry cannot be written", async () => {
    const { service, authorProfile, host, reportId } = await build((scope) => ({
      ...scope,
      audit: {
        recordModeratorAction: async () => {
          throw new Error("audit insert failed");
        },
      },
    }));

    await expect(service.suspend(MODERATOR, { reportId })).rejects.toThrow(
      "audit insert failed",
    );
    expect(authorProfile.suspendedAt).toBeNull();
    expect(host.auditEntries).toEqual([]);
  });
});

describe("ModerationService.unsuspend", () => {
  it("refuses a member", async () => {
    const { service, reportId } = await build();

    await expect(
      service.unsuspend(REPORTER, { reportId }),
    ).rejects.toBeInstanceOf(NotModeratorError);
  });

  it("lifts a suspension and records it", async () => {
    const { service, authorProfile, host, reportId } = await build();
    await service.suspend(MODERATOR, { reportId });

    await expect(service.unsuspend(MODERATOR, { reportId })).resolves.toEqual({
      handle: "GarageGuru",
      suspended: false,
      changed: true,
    });

    expect(authorProfile.suspendedAt).toBeNull();
    expect(host.auditEntries.at(-1)).toEqual({
      moderatorId: MODERATOR.userId,
      action: "community.moderation.unsuspend",
      targetId: authorProfile.id,
      metadata: { reportId, changed: true, selfFiled: false },
    });
  });

  it("reports no change for a profile that was not suspended", async () => {
    const { service, authorProfile, host, reportId } = await build();

    await expect(service.unsuspend(MODERATOR, { reportId })).resolves.toEqual({
      handle: "GarageGuru",
      suspended: false,
      changed: false,
    });
    expect(authorProfile.suspendedAt).toBeNull();
    expect(host.auditEntries).toHaveLength(1);
  });
});
