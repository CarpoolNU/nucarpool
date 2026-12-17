import { FakeCommunityHost } from "../host/fakeHost";
import { FakeProfileRepository } from "../testing/fakeProfileRepository";
import type { CommunityActor, Member } from "../actor";
import { UniqueViolation } from "./ports";
import {
  PSEUDONYM_ADJECTIVES,
  PSEUDONYM_NOUNS,
  PSEUDONYM_NUMBER_MIN,
  type RandomIndex,
} from "./domain/pseudonym";
import {
  ContentUnavailableError,
  HandleInvalidError,
  HandleTakenError,
  NotEligibleError,
  ProfileExistsError,
} from "../shared/errors";
import {
  FIRST_NAME_UNUSABLE_MESSAGE,
  NOT_A_PSEUDONYM_MESSAGE,
  ProfileService,
  type HandleChoice,
} from "./service";

const STUDENT: CommunityActor = { kind: "student", userId: "user-1" };
const OTHER_STUDENT: CommunityActor = { kind: "student", userId: "user-2" };

/**
 * A random source that hands out the pseudonyms named, in order, then repeats
 * the last. Each pseudonym is three draws: adjective, noun, number.
 */
const drawing = (...pseudonyms: [string, string, number][]): RandomIndex => {
  const draws = pseudonyms.flatMap(([adjective, noun, number]) => [
    (PSEUDONYM_ADJECTIVES as readonly string[]).indexOf(adjective),
    (PSEUDONYM_NOUNS as readonly string[]).indexOf(noun),
    number - PSEUDONYM_NUMBER_MIN,
  ]);
  if (draws.some((draw) => draw < 0)) {
    throw new Error("drawing() was given a word the lists do not hold");
  }
  let next = 0;
  return () => {
    const index =
      next < draws.length
        ? next
        : draws.length - 3 + ((next - draws.length) % 3);
    next += 1;
    return draws[index];
  };
};

const build = (random: RandomIndex = drawing(["Quiet", "Husky", 42])) => {
  const profiles = new FakeProfileRepository();
  const host = new FakeCommunityHost()
    .withAccount("user-1")
    .withNames("user-1", { preferredName: "Jonathan", name: "Jonathan Cho" })
    .withAccount("user-2")
    .withNames("user-2", { preferredName: "", name: "Jonathan Smith" });
  return {
    profiles,
    host,
    service: new ProfileService(profiles, host, random),
  };
};

const FIRST_NAME: HandleChoice = { kind: "firstName" };
const pseudonym = (handle: string): HandleChoice => ({
  kind: "pseudonym",
  handle,
});

/** A profile row straight into the repository, for tests not about claiming. */
const seedHandle = (
  profiles: FakeProfileRepository,
  userId: string,
  handle: string,
) =>
  profiles.insert({
    userId,
    handle,
    handleNormalized: handle.toLowerCase(),
    dateCreated: new Date("2026-10-01T00:00:00.000Z"),
  });

describe("ProfileService.create, choosing a pseudonym", () => {
  it("claims a generated pseudonym and returns only public fields", async () => {
    const { service } = build();

    const profile = await service.create(STUDENT, pseudonym("QuietHusky42"));

    expect(profile).toEqual({
      handle: "QuietHusky42",
      memberSince: "2026-10",
    });
    // The platform identity must not ride along.
    expect(Object.keys(profile)).not.toContain("userId");
  });

  it("accepts any pseudonym the grammar allows, not only the one last offered", async () => {
    const { service } = build();

    await expect(
      service.create(STUDENT, pseudonym("SwiftOtter10")),
    ).resolves.toMatchObject({ handle: "SwiftOtter10" });
  });

  it.each([
    ["a handle typed by hand", "husky_commuter"],
    ["a pseudonym in other casing", "quiethusky42"],
    ["a word outside the lists", "QuietBanana42"],
    ["a number out of range", "QuietHusky7"],
    ["a staff word dressed as one", "QuietModerator42"],
  ])("refuses %s, before any I/O", async (_label, handle) => {
    const { service, profiles } = build();
    const standing = jest.spyOn(
      FakeCommunityHost.prototype,
      "getAccountStanding",
    );

    const refusal = service.create(STUDENT, pseudonym(handle));

    await expect(refusal).rejects.toThrow(HandleInvalidError);
    await expect(refusal).rejects.toThrow(NOT_A_PSEUDONYM_MESSAGE);
    expect(standing).not.toHaveBeenCalled();
    expect(profiles.rows).toHaveLength(0);
    standing.mockRestore();
  });

  it("refuses a pseudonym somebody already holds, as taken", async () => {
    const { service } = build();
    await service.create(STUDENT, pseudonym("QuietHusky42"));

    await expect(
      service.create(OTHER_STUDENT, pseudonym("QuietHusky42")),
    ).rejects.toThrow(HandleTakenError);
  });

  it("lets exactly one of two concurrent claims on one pseudonym win", async () => {
    const { service } = build();

    const results = await Promise.allSettled([
      service.create(STUDENT, pseudonym("QuietHusky42")),
      service.create(OTHER_STUDENT, pseudonym("QuietHusky42")),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected");
    expect((rejected as PromiseRejectedResult).reason).toBeInstanceOf(
      HandleTakenError,
    );
  });

  it("stamps dateCreated from the injected clock, not the wall clock", async () => {
    const { service, host } = build();
    host.setNow(new Date("2027-03-15T00:00:00.000Z"));

    expect(
      (await service.create(STUDENT, pseudonym("QuietHusky42"))).memberSince,
    ).toBe("2027-03");
  });
});

describe("ProfileService.create, choosing a first name", () => {
  it("claims the first name the server derives", async () => {
    const { service, profiles } = build();

    await expect(service.create(STUDENT, FIRST_NAME)).resolves.toEqual({
      handle: "Jonathan",
      memberSince: "2026-10",
    });
    expect(profiles.rows[0]).toMatchObject({
      userId: "user-1",
      handle: "Jonathan",
      handleNormalized: "jonathan",
    });
  });

  it("numbers past every holder of the name, in any casing", async () => {
    const { service, profiles } = build();
    await seedHandle(profiles, "someone-else", "JONATHAN");
    await seedHandle(profiles, "another", "jonathan2");

    expect((await service.create(STUDENT, FIRST_NAME)).handle).toBe(
      "Jonathan3",
    );
  });

  it("takes the lowest free number, not the one after the highest", async () => {
    const { service, profiles } = build();
    await seedHandle(profiles, "someone-else", "Jonathan");
    await seedHandle(profiles, "another", "Jonathan3");

    expect((await service.create(STUDENT, FIRST_NAME)).handle).toBe(
      "Jonathan2",
    );
  });

  it("finds a free number past the first batch it looks up", async () => {
    const { service, profiles } = build();
    for (let n = 1; n <= 30; n++) {
      await seedHandle(
        profiles,
        `holder-${n}`,
        n === 1 ? "Jonathan" : `Jonathan${n}`,
      );
    }

    expect((await service.create(STUDENT, FIRST_NAME)).handle).toBe(
      "Jonathan31",
    );
  });

  it("falls back to the first word of the directory name when no preferred name is set", async () => {
    const { service } = build();

    // user-2 has `preferredName: ""` and `name: "Jonathan Smith"`.
    expect((await service.create(OTHER_STUDENT, FIRST_NAME)).handle).toBe(
      "Jonathan",
    );
  });

  it("gives two students with one first name two different handles, whatever order they claim in", async () => {
    const { service } = build();

    const [first, second] = await Promise.all([
      service.create(STUDENT, FIRST_NAME),
      service.create(OTHER_STUDENT, FIRST_NAME),
    ]);

    expect([first.handle, second.handle].sort()).toEqual([
      "Jonathan",
      "Jonathan2",
    ]);
  });

  it("renumbers instead of refusing when it loses the race for its number", async () => {
    const { service, profiles } = build();
    // Another session takes `Jonathan` between this claim's lookup and its
    // insert: the first insert is refused by the index, as it would be.
    const insert = profiles.insert.bind(profiles);
    let raced = false;
    jest.spyOn(profiles, "insert").mockImplementation(async (input) => {
      if (!raced) {
        raced = true;
        await seedHandle(profiles, "racer", "Jonathan");
        throw new UniqueViolation("handleNormalized");
      }
      return insert(input);
    });

    expect((await service.create(STUDENT, FIRST_NAME)).handle).toBe(
      "Jonathan2",
    );
  });

  it("gives up as taken after losing the race five times in a row", async () => {
    const { service, profiles } = build();
    const insert = jest
      .spyOn(profiles, "insert")
      .mockRejectedValue(new UniqueViolation("handleNormalized"));

    await expect(service.create(STUDENT, FIRST_NAME)).rejects.toThrow(
      HandleTakenError,
    );
    expect(insert).toHaveBeenCalledTimes(5);
  });

  it("refuses a second claim by the same user as a profile that exists, not a race to retry", async () => {
    const { service } = build();
    await service.create(STUDENT, FIRST_NAME);

    // Still a `student` actor here: the caller re-submitted rather than
    // re-resolving, so the userId index is what catches it.
    await expect(service.create(STUDENT, FIRST_NAME)).rejects.toThrow(
      ProfileExistsError,
    );
  });

  it.each([
    ["a name in another script", { preferredName: "", name: "王 小明" }],
    ["no name at all", { preferredName: "", name: null }],
    ["a staff word", { preferredName: "Staff", name: null }],
  ])("refuses %s, readably, and stores nothing", async (_label, names) => {
    const { service, host, profiles } = build();
    host.withNames("user-1", names);

    const refusal = service.create(STUDENT, FIRST_NAME);

    await expect(refusal).rejects.toThrow(HandleInvalidError);
    await expect(refusal).rejects.toThrow(FIRST_NAME_UNUSABLE_MESSAGE);
    expect(profiles.rows).toHaveLength(0);
  });
});

describe("ProfileService.create, for either choice", () => {
  it("refuses an actor who already resolved as a member", async () => {
    const { service } = build();
    const member: CommunityActor = {
      kind: "member",
      userId: "user-1",
      profile: { id: "p1", handle: "husky" },
    };

    await expect(service.create(member, FIRST_NAME)).rejects.toThrow(
      ProfileExistsError,
    );
    await expect(
      service.create(member, pseudonym("QuietHusky42")),
    ).rejects.toThrow(ProfileExistsError);
  });

  it.each([
    ["an unknown account", { exists: false }, /not found/i],
    ["an un-onboarded account", { isOnboarded: false }, /setting up/i],
    [
      "an account that has not accepted terms",
      { termsAccepted: false },
      /terms/i,
    ],
  ])("refuses %s", async (_label, standing, expected) => {
    const profiles = new FakeProfileRepository();
    const host = new FakeCommunityHost()
      .withAccount("user-1", standing)
      .withNames("user-1", { preferredName: "Jonathan" });
    const service = new ProfileService(profiles, host);

    for (const choice of [FIRST_NAME, pseudonym("QuietHusky42")]) {
      const refusal = service.create(STUDENT, choice);
      await expect(refusal).rejects.toThrow(NotEligibleError);
      await expect(refusal).rejects.toThrow(expected);
    }
    // Eligibility is the platform's answer, not Community's: nothing was stored.
    expect(await profiles.findByUserId("user-1")).toBeNull();
  });
});

describe("ProfileService.handleChoices", () => {
  it("previews the first-name handle and a free pseudonym", async () => {
    const { service } = build();

    await expect(service.handleChoices(STUDENT)).resolves.toEqual({
      firstName: "Jonathan",
      pseudonym: "QuietHusky42",
    });
  });

  it("previews the number a first-name claim would get", async () => {
    const { service, profiles } = build();
    await seedHandle(profiles, "someone-else", "Jonathan");

    expect((await service.handleChoices(STUDENT)).firstName).toBe("Jonathan2");
  });

  it("previews what the claim then stores", async () => {
    const { service, profiles } = build();
    await seedHandle(profiles, "someone-else", "Jonathan");

    const { firstName } = await service.handleChoices(STUDENT);

    expect((await service.create(STUDENT, FIRST_NAME)).handle).toBe(firstName);
  });

  it("offers no first name when the name leaves nothing usable", async () => {
    const { service, host } = build();
    host.withNames("user-1", { preferredName: "", name: "王 小明" });

    await expect(service.handleChoices(STUDENT)).resolves.toEqual({
      firstName: null,
      pseudonym: "QuietHusky42",
    });
  });

  it("skips a pseudonym somebody holds and offers the next one drawn", async () => {
    const { service, profiles } = build(
      drawing(["Quiet", "Husky", 42], ["Swift", "Otter", 17]),
    );
    await seedHandle(profiles, "someone-else", "quiethusky42");

    expect((await service.handleChoices(STUDENT)).pseudonym).toBe(
      "SwiftOtter17",
    );
  });

  it("offers a fresh pseudonym on every call", async () => {
    // Each call draws one batch of eight. The first batch is all one
    // pseudonym; the second starts on another.
    const { service } = build(
      drawing(
        ...Array.from({ length: 8 }, (): [string, string, number] => [
          "Quiet",
          "Husky",
          42,
        ]),
        ["Swift", "Otter", 17],
      ),
    );

    expect((await service.handleChoices(STUDENT)).pseudonym).toBe(
      "QuietHusky42",
    );
    expect((await service.handleChoices(STUDENT)).pseudonym).toBe(
      "SwiftOtter17",
    );
  });

  it("refuses a caller who already has a handle", async () => {
    const { service } = build();
    const member: CommunityActor = {
      kind: "member",
      userId: "user-1",
      profile: { id: "p1", handle: "husky" },
    };

    await expect(service.handleChoices(member)).rejects.toThrow(
      ProfileExistsError,
    );
  });
});

describe("ProfileService.requireStanding", () => {
  it("admits an account in good standing", async () => {
    const { service } = build();

    await expect(service.requireStanding("user-1")).resolves.toBeUndefined();
  });

  it.each([
    ["an unknown account", { exists: false }, "Account not found."],
    [
      "an un-onboarded account",
      { isOnboarded: false },
      "Finish setting up your profile first.",
    ],
    [
      "an account whose terms are not accepted",
      { termsAccepted: false },
      "Accept the terms of use first.",
    ],
  ])(
    "refuses %s with a readable message",
    async (_label, standing, message) => {
      const host = new FakeCommunityHost().withAccount("user-1", standing);
      const service = new ProfileService(new FakeProfileRepository(), host);

      const refusal = service.requireStanding("user-1");

      await expect(refusal).rejects.toThrow(NotEligibleError);
      await expect(refusal).rejects.toThrow(message);
    },
  );

  /**
   * A member whose terms went stale after the claim (SCRUM-803). The claim
   * checked standing once; holding a profile must not stand in for it later.
   */
  it("refuses a member whose terms went stale after the claim", async () => {
    const { service, host, profiles } = build();
    await seedHandle(profiles, "user-1", "husky");
    host.withAccount("user-1", { termsAccepted: false });

    await expect(service.requireStanding("user-1")).rejects.toThrow(
      "Accept the terms of use first.",
    );
  });
});

describe("ProfileService.me", () => {
  it("returns null before a handle is claimed", async () => {
    const { service } = build();
    expect(await service.me(STUDENT)).toBeNull();
  });

  it("returns the caller's own profile once claimed, not suspended", async () => {
    const { service, profiles } = build();
    await seedHandle(profiles, "user-1", "husky");
    expect(await service.me(STUDENT)).toEqual({
      handle: "husky",
      memberSince: "2026-10",
      suspended: false,
    });
  });

  // SCRUM-844: the page reads this to say so before the member tries to write.
  it("says the caller is suspended while a moderator's suspension stands, and not after it is lifted", async () => {
    const { profiles, service } = build();
    await seedHandle(profiles, "user-1", "husky");
    const stored = await profiles.findByUserId(STUDENT.userId);
    if (stored === null) throw new Error("the claim stored no profile");

    await profiles.suspend(stored.id, new Date("2026-12-01T00:00:00.000Z"));
    expect(await service.me(STUDENT)).toEqual({
      handle: "husky",
      memberSince: "2026-10",
      suspended: true,
    });

    await profiles.lift(stored.id);
    expect(await service.me(STUDENT)).toMatchObject({ suspended: false });
  });
});

describe("ProfileService.byHandle", () => {
  /**
   * A viewer who has claimed a handle, which is what the member tier means.
   *
   * Spelled out in every test here rather than hidden in `build()`, because
   * "the browser is as identifiable as the browsed" is the whole reason this
   * endpoint is member-only.
   */
  const VIEWER: Member = {
    kind: "member",
    userId: "user-2",
    profile: { id: "p2", handle: "viewer" },
  };

  it("resolves a handle through the same normalizer that claimed it", async () => {
    const { service, profiles } = build();
    await seedHandle(profiles, "user-1", "Avery");

    // `Avery` and `avery` are one handle, because `handleNormalized` is what
    // carries uniqueness. A lookup that did not normalize would make them two.
    expect(await service.byHandle(VIEWER, "avery")).toEqual({
      handle: "Avery",
      memberSince: "2026-10",
    });
  });

  it("returns only public fields", async () => {
    const { service, profiles } = build();
    await seedHandle(profiles, "user-1", "avery");

    const profile = await service.byHandle(VIEWER, "avery");

    expect(Object.keys(profile).sort()).toEqual(["handle", "memberSince"]);
  });

  it("refuses a handle nobody has claimed", async () => {
    const { service } = build();

    await expect(service.byHandle(VIEWER, "nobody")).rejects.toThrow(
      ContentUnavailableError,
    );
  });

  it.each([
    ["a handle with a space in it", "no spaces"],
    ["a reserved handle nobody holds", "admin"],
    ["a handle past the column width", "x".repeat(25)],
  ])("refuses %s as absent rather than as invalid", async (_label, handle) => {
    const { service } = build();

    // **NOT_FOUND, not BAD_REQUEST.** Every stored handle passed this same
    // parser, so one that fails it cannot name a profile. Reporting it as a
    // validation error would be a second, distinguishable refusal.
    await expect(service.byHandle(VIEWER, handle)).rejects.toThrow(
      ContentUnavailableError,
    );
  });

  it("still resolves a handle claimed before its word was reserved", async () => {
    const { service, profiles } = build();
    // Straight into the repository: `create` would now refuse this handle,
    // which is the point. It stands for a row stored before SCRUM-799.
    await profiles.insert({
      userId: "user-1",
      handle: "Moderator1",
      handleNormalized: "moderator1",
      dateCreated: new Date("2026-10-01T00:00:00Z"),
    });

    expect(await service.byHandle(VIEWER, "moderator1")).toEqual({
      handle: "Moderator1",
      memberSince: "2026-10",
    });
  });

  it("refuses a handle the viewer has a block with, identically to an absent one", async () => {
    const { service, host, profiles } = build();
    await seedHandle(profiles, "user-1", "avery");
    host.withBlocksFor(VIEWER.userId, ["user-1"]);

    const blocked = await service.byHandle(VIEWER, "avery").catch((e) => e);
    const absent = await service.byHandle(VIEWER, "nobody").catch((e) => e);

    // Same class, same message. A reader who can tell these apart can probe
    // handles for the people they have blocks with (spec §7.2).
    expect(blocked).toBeInstanceOf(ContentUnavailableError);
    expect(blocked.message).toBe(absent.message);
  });

  it("resolves a viewer's own handle", async () => {
    const { service, profiles } = build();
    await seedHandle(profiles, "user-1", "avery");
    const self: Member = {
      kind: "member",
      userId: "user-1",
      profile: { id: "p1", handle: "avery" },
    };

    expect((await service.byHandle(self, "avery")).handle).toBe("avery");
  });
});
