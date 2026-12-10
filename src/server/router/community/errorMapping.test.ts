import { TRPCError } from "@trpc/server";
import {
  AlreadyResolvedError,
  CategoryUnknownError,
  ContentUnavailableError,
  DuplicateContentError,
  HandleTakenError,
  NotEligibleError,
  NotModeratorError,
  RateLimitedError,
} from "../../community/shared/errors";
import { BUDGET_RULES, DAY_MS, HOUR_MS } from "../../community/budget/policy";
import { DOMAIN_ERROR_CODES, toTRPCError } from "./errorMapping";

describe("toTRPCError", () => {
  it("maps a domain error to its code and keeps the message", () => {
    try {
      toTRPCError(new HandleTakenError());
      fail("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(TRPCError);
      expect((error as TRPCError).code).toBe("CONFLICT");
      expect((error as TRPCError).message).toMatch(/already taken/i);
    }
  });

  it("answers NOT_FOUND for unavailable content so a block cannot be probed", () => {
    // If this were FORBIDDEN, a user could tell "exists but blocked" from
    // "does not exist" and map handles to people they have blocks with.
    expect(DOMAIN_ERROR_CODES.CONTENT_UNAVAILABLE).toBe("NOT_FOUND");
    expect(DOMAIN_ERROR_CODES.CATEGORY_UNKNOWN).toBe("NOT_FOUND");
  });

  it("uses FORBIDDEN, not UNAUTHORIZED, for an ineligible signed-in user", () => {
    // UNAUTHORIZED would send the client off to re-authenticate, which fixes
    // nothing: they are signed in and simply have no handle yet.
    expect(DOMAIN_ERROR_CODES.NOT_ELIGIBLE).toBe("FORBIDDEN");
  });

  it("rethrows a non-domain error untouched so masking still applies", () => {
    const fault = new Error("Invalid `prisma.user.findMany()` invocation");
    expect(() => toTRPCError(fault)).toThrow(fault);
  });

  it.each([
    [new NotEligibleError("no"), "FORBIDDEN"],
    [new ContentUnavailableError(), "NOT_FOUND"],
    [new CategoryUnknownError("x"), "NOT_FOUND"],
  ])("maps %s", (error, expected) => {
    expect(() => toTRPCError(error)).toThrow(
      expect.objectContaining({ code: expected }),
    );
  });
  it("maps no domain code to INTERNAL_SERVER_ERROR", () => {
    // `isServerFault` treats a TRPCError whose `cause` is a DomainError as a
    // refusal that keeps its charge, and that is only safe while no domain code
    // maps here to INTERNAL_SERVER_ERROR. Map one, and a genuine refusal would
    // start being refunded — a silent free channel through the rate limiter.
    expect(Object.values(DOMAIN_ERROR_CODES)).not.toContain(
      "INTERNAL_SERVER_ERROR",
    );
  });

  it("maps only input-shape rules to BAD_REQUEST", () => {
    // `isInputRefusal` refunds every BAD_REQUEST (SCRUM-802), on the grounds
    // that these rules are static and public, so a free probe of them
    // discloses nothing. Mapping a code here that answers a question about
    // stored data — whether a handle is taken, whether a post is there — would
    // make probing it free, the channel `HANDLE_CLAIM`'s limit exists to bound.
    // Adding a code to this list is that decision; make it on purpose.
    const badRequest = Object.entries(DOMAIN_ERROR_CODES)
      .filter(([, code]) => code === "BAD_REQUEST")
      .map(([domainCode]) => domainCode)
      .sort();
    expect(badRequest).toEqual([
      "HANDLE_INVALID",
      "TEXT_EMPTY",
      "TEXT_TOO_LONG",
    ]);
  });

  it("maps a rate-limited refusal to TOO_MANY_REQUESTS", () => {
    expect(() => toTRPCError(new RateLimitedError(HOUR_MS))).toThrow(
      expect.objectContaining({ code: "TOO_MANY_REQUESTS" }),
    );
  });

  it("maps a non-moderator refusal to FORBIDDEN", () => {
    expect(() => toTRPCError(new NotModeratorError())).toThrow(
      expect.objectContaining({ code: "FORBIDDEN" }),
    );
  });

  it("maps an already-resolved report to CONFLICT", () => {
    expect(() => toTRPCError(new AlreadyResolvedError())).toThrow(
      expect.objectContaining({ code: "CONFLICT" }),
    );
  });

  it("maps a duplicate post or comment to CONFLICT", () => {
    expect(() => toTRPCError(new DuplicateContentError("post"))).toThrow(
      expect.objectContaining({ code: "CONFLICT" }),
    );
  });

  it("refuses a duplicate in words a composer can show, naming no window", () => {
    // Shown as-is under the composer. A window disclosed is a window paced
    // around, for the reason `RateLimitedError` names no limit.
    for (const kind of ["post", "comment"] as const) {
      const message = new DuplicateContentError(kind).message;
      expect(message).toMatch(/already/i);
      expect(message).not.toMatch(/\d/);
    }
  });
});

describe("RateLimitedError", () => {
  // Written out rather than built from the constants, so a change to the
  // wording or to how the window is rounded fails here instead of passing by
  // construction (SCRUM-810).
  it("says how long to wait for an hourly budget", () => {
    expect(new RateLimitedError(HOUR_MS).message).toBe(
      "You're doing that too often. Try again in an hour.",
    );
  });

  it("says how long to wait for a daily budget, such as a handle claim", () => {
    expect(new RateLimitedError(DAY_MS).message).toBe(
      "You're doing that too often. Try again in 24 hours.",
    );
  });

  it("rounds a window up to whole hours, so the wait it names is never short", () => {
    // Waiting one full window always lands in a later bucket, so naming the
    // window is a true upper bound. Rounding down would not be.
    expect(new RateLimitedError(30 * 60 * 1000).message).toBe(
      "You're doing that too often. Try again in an hour.",
    );
    expect(new RateLimitedError(HOUR_MS + 1).message).toBe(
      "You're doing that too often. Try again in 2 hours.",
    );
  });

  it("names no action's limit", () => {
    // A limit disclosed is a limit designed around (spec §9.2). The window is
    // now said, the count still is not.
    for (const rule of Object.values(BUDGET_RULES)) {
      const message = new RateLimitedError(rule.windowMs).message;
      expect(message).not.toMatch(new RegExp(`\\b${rule.limit}\\b`));
    }
  });
});
