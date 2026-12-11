import {
  isMember,
  isModerator,
  requireMember,
  requireModerator,
} from "../../community/actor";
import {
  NotEligibleError,
  NotModeratorError,
  SuspendedError,
} from "../../community/shared/errors";
import { resolveActor } from "./actorResolution";

const profile = { id: "p1", handle: "HuskyCommuter", suspended: false };
const suspendedProfile = { ...profile, suspended: true };

/**
 * SCRUM-786. A suspended profile is its own kind, whatever the platform
 * permission, and is neither a member nor a moderator.
 */
describe("resolveActor with a suspended profile", () => {
  it.each(["USER", "ADMIN", "MANAGER"] as const)(
    "is suspended for %s",
    (permission) => {
      const actor = resolveActor(
        { id: "user-1", permission },
        suspendedProfile,
      );
      expect(actor.kind).toBe("suspended");
      expect(isMember(actor)).toBe(false);
      expect(isModerator(actor)).toBe(false);
    },
  );

  it("carries the handle but not the suspension flag", () => {
    const actor = resolveActor(
      { id: "user-1", permission: "USER" },
      suspendedProfile,
    );
    expect(actor.kind === "suspended" && actor.profile).toEqual({
      id: "p1",
      handle: "HuskyCommuter",
    });
  });
});

describe("requireMember", () => {
  it("refuses a suspended profile as suspended, not as missing a handle", () => {
    const actor = resolveActor(
      { id: "u1", permission: "USER" },
      suspendedProfile,
    );
    expect(() => requireMember(actor)).toThrow(SuspendedError);
    expect(() => requireMember(actor)).toThrow(
      "Your community account is suspended.",
    );
  });

  it("still sends a student to the handle prompt", () => {
    const actor = resolveActor({ id: "u1", permission: "USER" }, null);
    expect(() => requireMember(actor)).toThrow(NotEligibleError);
    expect(() => requireMember(actor)).toThrow(
      "Choose a community handle before posting.",
    );
  });

  it("admits a member who is not suspended", () => {
    const actor = resolveActor({ id: "u1", permission: "USER" }, profile);
    expect(requireMember(actor)).toBe(actor);
  });
});

describe("requireModerator with a suspended profile", () => {
  it("refuses an ADMIN whose profile is suspended", () => {
    const actor = resolveActor(
      { id: "u1", permission: "ADMIN" },
      suspendedProfile,
    );
    expect(() => requireModerator(actor)).toThrow(NotModeratorError);
  });
});

describe("resolveActor", () => {
  it("is a student with no profile, whatever their permission", () => {
    const actor = resolveActor({ id: "user-1", permission: "ADMIN" }, null);
    expect(actor.kind).toBe("student");
    expect(isMember(actor)).toBe(false);
  });

  it("is a member with a profile and the ordinary permission", () => {
    const actor = resolveActor({ id: "user-1", permission: "USER" }, profile);
    expect(actor.kind).toBe("member");
    expect(isModerator(actor)).toBe(false);
  });

  it.each(["ADMIN", "MANAGER"] as const)(
    "is a moderator for %s",
    (permission) => {
      const actor = resolveActor({ id: "user-1", permission }, profile);
      expect(isModerator(actor)).toBe(true);
    },
  );

  it("carries only the handle, never the platform identity", () => {
    const actor = resolveActor({ id: "user-1", permission: "USER" }, profile);
    // The transport layer never sees `handleNormalized` or the join date:
    // `ProfileRef` is what the actor carries, and it holds what gets rendered.
    expect(isMember(actor) && actor.profile).toEqual({
      id: "p1",
      handle: "HuskyCommuter",
    });
  });
});

describe("requireModerator", () => {
  it("returns the actor when they are a moderator", () => {
    const actor = resolveActor({ id: "u1", permission: "ADMIN" }, profile);
    expect(requireModerator(actor)).toBe(actor);
  });

  it("refuses a member", () => {
    const actor = resolveActor({ id: "u1", permission: "USER" }, profile);
    expect(() => requireModerator(actor)).toThrow(NotModeratorError);
  });

  it("refuses a student, who has no handle at all", () => {
    const actor = resolveActor({ id: "u1", permission: "USER" }, null);
    expect(() => requireModerator(actor)).toThrow(NotModeratorError);
  });

  it("accepts a MANAGER, matching the platform's adminRouter predicate", () => {
    const actor = resolveActor({ id: "u1", permission: "MANAGER" }, profile);
    expect(requireModerator(actor)).toBe(actor);
  });
});
