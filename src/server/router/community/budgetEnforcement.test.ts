import { TRPCError, type TRPC_ERROR_CODE_KEY } from "@trpc/server";
import { z } from "zod";
import { BudgetService } from "../../community/budget/service";
import type { BudgetClaim } from "../../community/budget/ports";
import { FakeCommunityHost } from "../../community/host/fakeHost";
import { FakeBudgetRepository } from "../../community/testing/fakeBudgetRepository";
import {
  CategoryUnknownError,
  ContentUnavailableError,
  DuplicateContentError,
  HandleInvalidError,
  HandleTakenError,
  NotAuthorError,
  RateLimitedError,
  TextEmptyError,
  TextTooLongError,
} from "../../community/shared/errors";
import { router } from "../createRouter";
import type { Context } from "../context";
import {
  isInputRefusal,
  isServerFault,
  runWithClaim,
} from "./budgetEnforcement";
import { budgetedMember } from "./procedures";
import { formatRateLimited } from "./rateLimitLog";

const USER = "user-1";

const granted = (): BudgetClaim & { refund: jest.Mock } => ({
  claimed: true,
  refund: jest.fn(async () => undefined),
});

const refused = (): BudgetClaim & { refund: jest.Mock } => ({
  claimed: false,
  refund: jest.fn(async () => undefined),
});

describe("isServerFault", () => {
  it("is false for a domain error", () => {
    expect(isServerFault(new HandleTakenError())).toBe(false);
  });

  it.each<TRPC_ERROR_CODE_KEY>([
    "BAD_REQUEST",
    "NOT_FOUND",
    "CONFLICT",
    "FORBIDDEN",
    "TOO_MANY_REQUESTS",
  ])("is false for a client-coded TRPCError (%s)", (code) => {
    expect(isServerFault(new TRPCError({ code }))).toBe(false);
  });

  it("is true for an INTERNAL_SERVER_ERROR TRPCError", () => {
    expect(
      isServerFault(new TRPCError({ code: "INTERNAL_SERVER_ERROR" })),
    ).toBe(true);
  });

  it("is true for a non-Error throw", () => {
    expect(isServerFault("boom")).toBe(true);
    expect(isServerFault(undefined)).toBe(true);
  });

  it("is false for a server fault wrapping a domain error", () => {
    // tRPC converts anything thrown out of a handler with
    // `getTRPCErrorFromUnknown`, which wraps a non-TRPCError as
    // INTERNAL_SERVER_ERROR and hangs the original off `cause`. So a procedure
    // that forgot `mapDomainErrors` presents its domain refusal as a server
    // fault — and refunding it would restore exactly the free probe channel
    // spec §5's belt-and-braces `DomainError` arm was written to close.
    const wrapped = new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      cause: new HandleTakenError(),
    });
    expect(isServerFault(wrapped)).toBe(false);
  });
});

describe("isInputRefusal", () => {
  // SCRUM-802. Input-shape rules are static and public, so a refusal on them
  // reveals nothing about anyone else's data and is refunded.
  it.each([
    ["TEXT_EMPTY", new TextEmptyError("Post can't be empty.")],
    ["TEXT_TOO_LONG", new TextTooLongError("Comment is too long.")],
    ["HANDLE_INVALID", new HandleInvalidError("Enter a handle.")],
  ])("is true for the domain's %s, raw or mapped", (_code, error) => {
    expect(isInputRefusal(error)).toBe(true);
    expect(
      isInputRefusal(new TRPCError({ code: "BAD_REQUEST", cause: error })),
    ).toBe(true);
  });

  it("is true for a BAD_REQUEST with no domain cause", () => {
    expect(isInputRefusal(new TRPCError({ code: "BAD_REQUEST" }))).toBe(true);
  });

  it("is true for an input refusal a procedure forgot to map", () => {
    // tRPC wraps the raw domain error as INTERNAL_SERVER_ERROR and hangs it off
    // `cause`, as for `isServerFault` above. The code on the wire is not the
    // refusal's; the cause is.
    const wrapped = new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      cause: new TextEmptyError("Post can't be empty."),
    });
    expect(isInputRefusal(wrapped)).toBe(true);
  });

  it.each([
    ["HANDLE_TAKEN", new HandleTakenError()],
    ["CONTENT_UNAVAILABLE", new ContentUnavailableError()],
    ["CATEGORY_UNKNOWN", new CategoryUnknownError("nope")],
    ["NOT_AUTHOR", new NotAuthorError()],
    ["DUPLICATE_CONTENT", new DuplicateContentError("post")],
  ])(
    "is false for %s, which answers a question about stored data",
    (_code, error) => {
      expect(isInputRefusal(error)).toBe(false);
      expect(
        isInputRefusal(new TRPCError({ code: "NOT_FOUND", cause: error })),
      ).toBe(false);
    },
  );

  it("is false for a server fault", () => {
    expect(
      isInputRefusal(new TRPCError({ code: "INTERNAL_SERVER_ERROR" })),
    ).toBe(false);
    expect(isInputRefusal(new Error("boom"))).toBe(false);
    expect(isInputRefusal(undefined)).toBe(false);
  });
});

describe("runWithClaim", () => {
  it("throws RateLimitedError and never runs the body on a refused claim", async () => {
    const run = jest.fn();
    await expect(
      runWithClaim(refused(), "POST_CREATE", run),
    ).rejects.toBeInstanceOf(RateLimitedError);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    // A handle claim is budgeted by the day, and a student refused one was
    // told only "later" — the SCRUM-810 case.
    ["HANDLE_CLAIM", "Try again in 24 hours."],
    ["POST_CREATE", "Try again in an hour."],
  ] as const)(
    "tells a refused %s how long to wait, from its rule",
    async (action, wait) => {
      await expect(runWithClaim(refused(), action, jest.fn())).rejects.toThrow(
        `You're doing that too often. ${wait}`,
      );
    },
  );

  it("returns the body's value and keeps the charge on success", async () => {
    const claim = granted();
    await expect(
      runWithClaim(claim, "POST_CREATE", async () => "ok"),
    ).resolves.toBe("ok");
    expect(claim.refund).not.toHaveBeenCalled();
  });

  it("keeps the charge when the body throws a domain refusal", async () => {
    const claim = granted();
    await expect(
      runWithClaim(claim, "POST_CREATE", async () => {
        throw new HandleTakenError();
      }),
    ).rejects.toBeInstanceOf(HandleTakenError);
    expect(claim.refund).not.toHaveBeenCalled();
  });

  it("keeps the charge when the body throws CONTENT_UNAVAILABLE as a mapped TRPCError", async () => {
    // The probe pays. §7.2 makes deleted, hidden and blocked-author content
    // indistinguishable precisely so content cannot be enumerated; refunding
    // every failed probe would hand that channel back.
    const claim = granted();
    await expect(
      runWithClaim(claim, "POST_CREATE", async () => {
        throw new TRPCError({
          code: "NOT_FOUND",
          cause: new ContentUnavailableError(),
        });
      }),
    ).rejects.toBeInstanceOf(TRPCError);
    expect(claim.refund).not.toHaveBeenCalled();
  });

  it("refunds when the body throws a server fault, and rethrows it", async () => {
    const claim = granted();
    const fault = new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
    await expect(
      runWithClaim(claim, "POST_CREATE", async () => {
        throw fault;
      }),
    ).rejects.toBe(fault);
    expect(claim.refund).toHaveBeenCalledTimes(1);
  });

  it("refunds when the body refuses the input, and rethrows it", async () => {
    const claim = granted();
    const refusal = new TRPCError({
      code: "BAD_REQUEST",
      cause: new TextEmptyError("Post can't be empty."),
    });
    await expect(
      runWithClaim(claim, "POST_CREATE", async () => {
        throw refusal;
      }),
    ).rejects.toBe(refusal);
    expect(claim.refund).toHaveBeenCalledTimes(1);
  });

  it("refunds a non-Error throw", async () => {
    const claim = granted();
    await expect(
      runWithClaim(claim, "POST_CREATE", async () => {
        throw "boom";
      }),
    ).rejects.toBe("boom");
    expect(claim.refund).toHaveBeenCalledTimes(1);
  });
});

describe("a claim that fails", () => {
  it("propagates a failed claim and attempts no refund", async () => {
    const repository = new FakeBudgetRepository();
    repository.failNextClaim(new Error("connection pool exhausted"));
    const service = new BudgetService(repository, new FakeCommunityHost());

    await expect(service.claim(USER, "POST_CREATE")).rejects.toThrow(
      "connection pool exhausted",
    );
  });
});

/**
 * The middleware over a real procedure.
 *
 * These exist because the unit tests above cannot see the one thing most
 * likely to be wrong: tRPC does not reject `next()` when a handler throws — it
 * catches and resolves `{ ok: false, error }` — so a middleware written as
 * `try { return await next() } catch { refund() }` compiles, reads correctly,
 * and never refunds anything.
 */
describe("budgetedMember over a real procedure", () => {
  // The shape of `posts.create`'s category field, which is the refusal
  // SCRUM-802 was observed with live: an empty slug fails `min(1)`.
  const input = z.object({ categorySlug: z.string().min(1).max(32) });
  const VALID = { categorySlug: "commute" };
  const MALFORMED = { categorySlug: "" };

  const build = (handler: () => Promise<unknown>) => {
    const repository = new FakeBudgetRepository();
    const host = new FakeCommunityHost();
    const budgets = new BudgetService(repository, host);

    const appRouter = router({
      act: budgetedMember("POST_CREATE", input).mutation(() => handler()),
    });

    const ctx = {
      session: { user: { id: USER, permission: "USER" } },
      community: {
        profiles: {
          profileRef: async () => ({ id: "p1", handle: "HuskyCommuter" }),
          // In good standing: the member tier re-reads it (SCRUM-803), and
          // these tests are about the budget behind it.
          requireStanding: async () => undefined,
        },
        budgets,
      },
    } as unknown as Context;

    return { caller: appRouter.createCaller(ctx), repository, budgets, host };
  };

  const windowStart = () => new Date("2026-10-09T12:00:00.000Z");

  it("charges a successful write", async () => {
    const { caller, repository } = build(async () => "written");

    await expect(caller.act(VALID)).resolves.toBe("written");

    expect(repository.countFor(USER, "POST_CREATE", windowStart())).toBe(1);
  });

  it("refuses with TOO_MANY_REQUESTS once the budget is spent", async () => {
    const { caller } = build(async () => "written");
    for (let i = 0; i < 10; i++) {
      await caller.act(VALID);
    }

    // Not INTERNAL_SERVER_ERROR: a domain error thrown out of middleware is
    // wrapped as a server fault unless the middleware maps it first.
    await expect(caller.act(VALID)).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
    });
  });

  it("does not run the handler once the budget is spent", async () => {
    const handler = jest.fn(async () => "written");
    const { caller } = build(handler);
    for (let i = 0; i < 10; i++) {
      await caller.act(VALID);
    }
    handler.mockClear();

    await expect(caller.act(VALID)).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("refunds the charge when the handler faults", async () => {
    const { caller, repository } = build(async () => {
      throw new Error("Invalid `prisma.communityPost.create()` invocation");
    });

    await expect(caller.act(VALID)).rejects.toThrow();

    expect(repository.countFor(USER, "POST_CREATE", windowStart())).toBe(0);
  });

  it("keeps the charge when the handler refuses on domain grounds", async () => {
    const { caller, repository } = build(async () => {
      throw new TRPCError({
        code: "NOT_FOUND",
        cause: new ContentUnavailableError(),
      });
    });

    await expect(caller.act(VALID)).rejects.toThrow();

    expect(repository.countFor(USER, "POST_CREATE", windowStart())).toBe(1);
  });

  describe("a call the input schema refuses (SCRUM-802)", () => {
    it("is refused as BAD_REQUEST without touching the budget", async () => {
      const handler = jest.fn(async () => "written");
      const { caller, repository, budgets } = build(handler);
      const claim = jest.spyOn(budgets, "claim");

      await expect(caller.act(MALFORMED)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });

      // Not claimed and refunded: never claimed. Malformed input costs no
      // statement against the budget table at all.
      expect(claim).not.toHaveBeenCalled();
      expect(handler).not.toHaveBeenCalled();
      expect(repository.countFor(USER, "POST_CREATE", windowStart())).toBe(0);
    });

    it("leaves the whole budget for the corrected submission and the rest", async () => {
      // The live reproduction: one refused composer submission, then the
      // limit's worth of posts. Before the fix the tenth was refused with 429.
      const { caller } = build(async () => "written");

      await expect(caller.act(MALFORMED)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      for (let i = 0; i < 10; i++) {
        await expect(caller.act(VALID)).resolves.toBe("written");
      }
      await expect(caller.act(VALID)).rejects.toMatchObject({
        code: "TOO_MANY_REQUESTS",
      });
    });

    it("still says BAD_REQUEST once the budget is spent", async () => {
      // The input is wrong whatever the budget says, and only one of the two
      // answers tells the user something they can fix.
      const { caller } = build(async () => "written");
      for (let i = 0; i < 10; i++) {
        await caller.act(VALID);
      }

      await expect(caller.act(MALFORMED)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
    });
  });

  it("refunds the charge when the handler refuses the input", async () => {
    // A domain rule Zod does not express — here, text that is only
    // whitespace — arrives as BAD_REQUEST from inside the handler, after the
    // claim. It is refunded, so the count is as if the call never happened.
    const { caller, repository } = build(async () => {
      throw new TRPCError({
        code: "BAD_REQUEST",
        cause: new TextEmptyError("Post can't be empty."),
      });
    });

    await expect(caller.act(VALID)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });

    expect(repository.countFor(USER, "POST_CREATE", windowStart())).toBe(0);
  });

  describe("the rate-limit log line", () => {
    let warn: jest.SpyInstance;
    beforeEach(() => {
      warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    });
    afterEach(() => warn.mockRestore());

    const spend = async (caller: {
      act: (input: typeof VALID) => Promise<unknown>;
    }) => {
      for (let i = 0; i < 10; i++) {
        await caller.act(VALID);
      }
    };

    it("writes nothing for a granted call", async () => {
      const { caller } = build(async () => "written");

      await spend(caller);

      expect(warn).not.toHaveBeenCalled();
    });

    it("writes exactly one line for a refused call", async () => {
      const { caller } = build(async () => "written");
      await spend(caller);

      await expect(caller.act(VALID)).rejects.toMatchObject({
        code: "TOO_MANY_REQUESTS",
      });

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]).toHaveLength(1);
      expect(String(warn.mock.calls[0][0]).split("\n")).toHaveLength(1);
    });

    it("names the procedure and the action, and not the user", async () => {
      const { caller } = build(async () => "written");
      await spend(caller);

      await expect(caller.act(VALID)).rejects.toThrow();

      const line = String(warn.mock.calls[0][0]);
      expect(line).toBe(
        formatRateLimited({
          path: "act",
          type: "mutation",
          action: "POST_CREATE",
        }),
      );
      expect(line).not.toContain(USER);
      expect(line).not.toContain("HuskyCommuter");
    });

    it("writes nothing when the handler refuses on domain grounds", async () => {
      // A charged refusal from the handler is not a budget hit. Only the
      // claim being refused is.
      const { caller } = build(async () => {
        throw new TRPCError({
          code: "NOT_FOUND",
          cause: new ContentUnavailableError(),
        });
      });

      await expect(caller.act(VALID)).rejects.toThrow();

      expect(warn).not.toHaveBeenCalled();
    });
  });

  it("fails closed when the claim statement itself throws", async () => {
    const handler = jest.fn(async () => "written");
    const { caller, repository } = build(handler);
    repository.failNextClaim(new Error("connection pool exhausted"));

    await expect(caller.act(VALID)).rejects.toThrow();

    // The write did not happen. Admitting it would buy availability that is not
    // real: it targets the database that just refused the claim (spec §6).
    expect(handler).not.toHaveBeenCalled();
  });
});
