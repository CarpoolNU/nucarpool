import { Permission } from "@prisma/client";
import type { Session } from "next-auth";
import { appRouter } from "./index";
import { adminRouter, protectedRouter } from "./createRouter";
import type { Context } from "./context";
import {
  communityMemberProcedure,
  communityModeratorProcedure,
  communityStudentProcedure,
} from "./community/procedures";
import type { CommunityServices } from "../community/composition";
import type { AccountStanding } from "../community/host/CommunityHostPort";
import { FakeCommunityHost } from "../community/host/fakeHost";
import { ProfileService } from "../community/identity/service";
import { FakeProfileRepository } from "../community/testing/fakeProfileRepository";

/**
 * Every tRPC procedure is classified, and every classification is enforced.
 *
 * `authorization.test.ts` beside this file tests the middleware contract in
 * depth - the positive paths, the MANAGER gate, the session-with-no-user case.
 * What it could not do is tell you about a procedure nobody remembered to add
 * to it. Its tables are hand-kept, so `getAuditLog` shipped with no rejection
 * test at all, and `user.recommendations.me`, `mapbox.geoJsonUserList`,
 * `mapbox.getDirections`, `user.blocks.me` and `user.blocks.unblock` had no
 * anonymous-caller test either. Changing `getAuditLog` from `adminRouter` to
 * `protectedRouter` - one word - would have handed every signed-in student the
 * actor and target ids of every permission change in the system, and left the
 * suite green.
 *
 * So this file does not list procedures to test. It reads the router and
 * requires that every procedure in it appears in `PROCEDURE_AUTHORIZATION`
 * below. A new procedure fails `covers every procedure in appRouter` until
 * somebody writes down what it is, and the write-down is then checked three
 * ways:
 *
 *   1. **Structurally**, against the middleware the procedure was actually
 *      built with. This is the check that catches a downgrade, and it needs no
 *      input, no mock and no resolver - `adminRouter` and `protectedRouter`
 *      are different objects, so a procedure cannot claim one and carry the
 *      other.
 *   2. **Behaviourally, anonymous**, over every gated procedure.
 *   3. **Behaviourally, as a USER**, over every admin procedure.
 *
 * (2) and (3) are possible for *every* procedure, including those that take
 * required input, because the auth middleware runs before input validation -
 * the property `authorization.test.ts` pins directly in "rejects an anonymous
 * caller of a procedure with input, before validating it". Each procedure is
 * therefore invoked with `undefined`, and a gate that rejects is the only
 * reason the call can fail with UNAUTHORIZED rather than BAD_REQUEST.
 */

/** What authorization a procedure is required to carry. */
type ProcedureClass = "public" | "protected" | "admin";

/**
 * The classification of every procedure in `appRouter`.
 *
 * Adding a row is a deliberate act and the only way to make the suite pass
 * again after adding a procedure. Pick the class the procedure *should* have,
 * not the one it happens to have: the tests below compare this against the
 * real middleware, so a wrong row fails rather than being adopted.
 *
 * `admin` means `adminRouter`, which rejects `permission === "USER"`. Note
 * that `updateUserPermission` carries a further MANAGER-only check inside its
 * resolver; that is not an authorization *class* and is tested where it lives,
 * in `authorization.test.ts`.
 */
const PROCEDURE_AUTHORIZATION: Record<string, ProcedureClass> = {
  "user.me": "protected",
  "user.edit": "protected",
  "user.getPresignedUrl": "protected",
  "user.getPresignedDownloadUrl": "protected",
  "user.recordProfilePictureUpload": "protected",
  "user.removeProfilePicture": "protected",
  "user.acceptTerms": "protected",
  "user.completeTutorial": "protected",
  "user.completeCommunityIntro": "protected",
  "user.favorites.me": "protected",
  "user.favorites.edit": "protected",
  "user.messages.getUnreadMessageCount": "protected",
  "user.messages.conversation": "protected",
  "user.messages.sendMessage": "protected",
  "user.messages.markMessagesAsRead": "protected",
  "user.recommendations.me": "protected",
  "user.recommendations.riderDemand": "protected",
  "user.requests.me": "protected",
  "user.requests.create": "protected",
  "user.requests.delete": "protected",
  "user.groups.me": "protected",
  "user.groups.create": "protected",
  "user.groups.delete": "protected",
  "user.groups.edit": "protected",
  "user.groups.updatePreferences": "protected",
  "user.emails.sendRequestNotification": "protected",
  "user.emails.sendMessageNotification": "protected",
  "user.emails.sendAcceptanceNotification": "protected",
  "user.blocks.me": "protected",
  "user.blocks.block": "protected",
  "user.blocks.unblock": "protected",
  "user.reports.create": "protected",
  // `me` lists only the caller's own reports, scoped by `ctx.session` and
  // taking no input at all - so "signed in" really is the whole gate here,
  // and a downgrade to `public` would expose nothing, because an anonymous
  // caller has no reports. It is `protected` because there is no caller to
  // scope to without a session, not as a second line of defence.
  "user.reports.me": "protected",
  // The same shape as `reports.me` above, and `protected` for the same
  // reason: it takes no input, derives the reader from `ctx.session`, and
  // returns only pairings that name that reader. There is no caller to scope
  // to without a session. It must never become `public` - the rows pair two
  // real users by id, and an unscoped read of them would be the social graph
  // the retention decision on SCRUM-623 deliberately kept private.
  "user.pastConnections.me": "protected",
  // The admin surface. Each of these reads or writes something a student must
  // not reach: the full user table, the dashboard aggregates, the report queue
  // (which carries message text from reported conversations), the permission
  // register, and the audit log of who changed whose permission.
  "user.admin.getAllUsers": "admin",
  "user.admin.getDateRange": "admin",
  "user.admin.getDashboardSeries": "admin",
  // SCRUM-829: aggregate campaign series and export. Admin-only, like the
  // dashboard they feed; a student must not read platform-wide counts.
  "user.admin.getCampaignSeries": "admin",
  "user.admin.getCampaignExport": "admin",
  // SCRUM-832: the report export's one-transaction dataset, the union of
  // the campaign export and the dashboard's legacy aggregates.
  "user.admin.getReportDataset": "admin",
  "user.admin.getDashboardStats": "admin",
  "user.admin.updateUserPermission": "admin",
  // `admin` is the class, but the resolver additionally requires MANAGER —
  // the same arrangement as `updateUserPermission` above, and tested the
  // same way, in `admin.test.ts` rather than here.
  "user.admin.setUserToViewer": "admin",
  "user.admin.getAuditLog": "admin",
  "user.admin.getReports": "admin",
  "user.admin.resolveReport": "admin",
  // Mapbox spends API quota and `geoJsonUserList` returns other users'
  // start and end coordinates, so none of these is public either.
  "mapbox.search": "protected",
  "mapbox.geoJsonUserList": "protected",
  "mapbox.getDirections": "protected",
  // Community (SCRUM-742). Every tier in `router/community/procedures.ts`
  // extends `protectedRouter`, so `protected` is the class all of these carry.
  // What a tier adds on top is not an authorization *class* in this file's
  // sense. Which tier each procedure carries is pinned in `COMMUNITY_TIER`
  // below, along with what each tier does with account standing (SCRUM-803).
  // The tiers' other rules are tested where they live: the author check in
  // `authorWriteTier.test.ts`, and the moderator tier in
  // `moderationTier.test.ts`. That tier demands a handle *and* the same
  // `permission !== "USER"` predicate `adminRouter` applies, so the moderation
  // rows below are no weaker than `admin` - but they are not built with
  // `adminRouter`, and a row here must name the gate a procedure really has.
  // While `NEXT_PUBLIC_COMMUNITY_ENABLED` is off, every one of them refuses a
  // signed-in caller too; `communityHost.test.ts` sweeps that.
  "community.profiles.me": "protected",
  "community.profiles.create": "protected",
  "community.profiles.handleChoices": "protected",
  "community.profiles.byHandle": "protected",
  "community.profiles.posts": "protected",
  "community.posts.categories": "protected",
  "community.posts.list": "protected",
  "community.posts.byId": "protected",
  "community.posts.create": "protected",
  "community.posts.edit": "protected",
  "community.posts.delete": "protected",
  "community.comments.list": "protected",
  "community.comments.create": "protected",
  "community.comments.edit": "protected",
  "community.comments.delete": "protected",
  "community.votes.vote": "protected",
  "community.votes.unvote": "protected",
  "community.saved.list": "protected",
  "community.saved.save": "protected",
  "community.saved.unsave": "protected",
  "community.reports.create": "protected",
  "community.moderation.queue": "protected",
  "community.moderation.review": "protected",
  "community.moderation.identify": "protected",
  "community.moderation.thread": "protected",
  "community.moderation.suspend": "protected",
  "community.moderation.unsuspend": "protected",
};

/**
 * Tripwire, in the spirit of `MIN_EXPECTED_PAGES` in
 * `scripts/check-page-routes.js`. The dangerous failure of this file is not a
 * failing test but a vacuous one: if a tRPC upgrade moved or renamed
 * `_def.procedures`, every sweep below would iterate an empty list and pass.
 * There are 40 procedures today; this refuses to run a check much weaker than
 * that while pretending otherwise.
 */
const MIN_EXPECTED_PROCEDURES = 35;

/**
 * tRPC's internals, read deliberately.
 *
 * `_def` is not part of the public API and these casts are the admission of
 * that. It is still the right subject: the question "what gate is this
 * procedure built with" has no behavioural answer that does not also run the
 * resolver, and the structural answer is exact. An upgrade that changes the
 * shape fails the tripwire above rather than quietly passing.
 */
type ProcedureInternals = {
  _def: { middlewares: unknown[]; type: string };
};

const routerProcedures = (): Record<string, ProcedureInternals> =>
  (
    appRouter as unknown as {
      _def: { procedures: Record<string, ProcedureInternals> };
    }
  )._def.procedures;

/**
 * The two gate middlewares, taken from the exported builders rather than from
 * `createRouter.ts`'s unexported `isProtected`/`isAdmin`.
 *
 * That is the stronger reference: it is the same object a procedure gets by
 * being declared `protectedRouter.query(...)`, so identity comparison answers
 * "was this built with that builder" and not merely "does it use a middleware
 * that resembles it". A third builder added later matches neither and
 * classifies as `public`, which fails against whatever its map row says - the
 * new gate has to be taught to this file before its procedures pass.
 */
const gateOf = (builder: unknown) =>
  (builder as ProcedureInternals)._def.middlewares[0];

const PROTECTED_GATE = gateOf(protectedRouter);
const ADMIN_GATE = gateOf(adminRouter);

/**
 * `includes` rather than `middlewares[0]`, so wrapping a builder in a further
 * `.use(...)` later does not silently reclassify everything it builds.
 */
const classOf = (procedure: ProcedureInternals): ProcedureClass | "both" => {
  const middlewares = procedure._def.middlewares;
  const isProtected = middlewares.includes(PROTECTED_GATE);
  const isAdmin = middlewares.includes(ADMIN_GATE);

  if (isProtected && isAdmin) {
    return "both";
  }
  return isAdmin ? "admin" : isProtected ? "protected" : "public";
};

const classifiedPaths = Object.keys(PROCEDURE_AUTHORIZATION);

const pathsOfClass = (wanted: ProcedureClass) =>
  classifiedPaths.filter((path) => PROCEDURE_AUTHORIZATION[path] === wanted);

/**
 * A `ctx.prisma` that cannot be used without saying so.
 *
 * Every assertion below is "the gate rejected this caller", and the way that
 * claim goes wrong is the resolver running anyway. A plain mock would let it
 * run and return `undefined` from every delegate; this records the first
 * property touched and throws, so a removed gate reports *which* resolver got
 * through instead of failing somewhere further downstream.
 */
const refusingPrisma = () => {
  const touched: string[] = [];
  const prisma = new Proxy(
    {},
    {
      get: (_target, property) => {
        const key = String(property);
        touched.push(key);
        throw new Error(
          `the resolver reached ctx.prisma.${key}; the authorization gate did not reject this caller`,
        );
      },
    },
  );

  return { prisma, touched };
};

const buildSession = (permission: Permission): Session => ({
  expires: "2099-01-01T00:00:00.000Z",
  user: {
    id: "user-1",
    isOnboarded: true,
    tutorialCompleted: true,
    permission,
  },
});

/**
 * Resolves a dotted procedure path against a caller.
 *
 * `appRouter.createCaller` returns the nested shape the frontend sees, so
 * `user.admin.getAuditLog` is three property reads. Walking the string is what
 * lets the sweeps be driven by the router's own path list rather than by hand.
 */
const invoke = (session: Session | null, path: string) => {
  const { prisma, touched } = refusingPrisma();
  const caller = appRouter.createCaller({
    req: undefined,
    res: undefined,
    session,
    prisma,
    sesClient: { send: jest.fn() },
  } as unknown as Context);

  const procedure = path
    .split(".")
    .reduce<Record<string, unknown>>(
      (node, key) => node[key] as Record<string, unknown>,
      caller as unknown as Record<string, unknown>,
    ) as unknown as (input?: unknown) => Promise<unknown>;

  return { call: () => procedure(undefined), touched };
};

/**
 * Asserts a caller was rejected by a gate, and that nothing else rejected it
 * first.
 *
 * The code matters as much as the rejection. `BAD_REQUEST` would mean input
 * validation answered before the gate - a pass for the wrong reason, and the
 * thing that would make this whole file meaningless if the middleware order
 * ever changed.
 */
const expectGateRejection = async (session: Session | null, path: string) => {
  const { call, touched } = invoke(session, path);

  await expect(call()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  expect(touched).toEqual([]);
};

describe("PROCEDURE_AUTHORIZATION", () => {
  it("reads a plausible number of procedures off the router", () => {
    expect(Object.keys(routerProcedures()).length).toBeGreaterThanOrEqual(
      MIN_EXPECTED_PROCEDURES,
    );
  });

  it("distinguishes the protected gate from the admin gate", () => {
    // If these were ever the same object every classification below would be
    // meaningless, and `adminRouter` would be `protectedRouter` in any case.
    expect(PROTECTED_GATE).toBeDefined();
    expect(ADMIN_GATE).toBeDefined();
    expect(PROTECTED_GATE).not.toBe(ADMIN_GATE);
  });

  it("covers every procedure in appRouter, and no procedure that is gone", () => {
    // One assertion over sorted sets rather than two `contains` loops: the
    // failure output then names both the unclassified procedure and the stale
    // row, which are the two ways this drifts.
    expect(classifiedPaths.slice().sort()).toEqual(
      Object.keys(routerProcedures()).sort(),
    );
  });

  it("classifies nothing as public", () => {
    /*
     * `CLAUDE.md` records that plain `procedure` is public and currently
     * unused, and every procedure is gated today. This pins that: a public
     * procedure is the one class with no gate at all, so adding one should
     * require editing an assertion that says out loud that none existed.
     */
    expect(pathsOfClass("public")).toEqual([]);
  });
});

describe("the gate each procedure was built with", () => {
  it.each(classifiedPaths)(
    "builds %s with the middleware its classification names",
    (path) => {
      const procedure = routerProcedures()[path];

      expect(procedure).toBeDefined();
      expect(classOf(procedure!)).toBe(PROCEDURE_AUTHORIZATION[path]);
    },
  );
});

describe("an anonymous caller", () => {
  /*
   * `session: null` is what `createContext` produces when the request carries
   * no cookie. Every gated procedure, with no exceptions list - which is the
   * point of the sweep.
   */
  const gated = classifiedPaths.filter(
    (path) => PROCEDURE_AUTHORIZATION[path] !== "public",
  );

  it.each(gated)("is rejected by %s", async (path) => {
    await expectGateRejection(null, path);
  });
});

describe("a USER-permission caller", () => {
  /*
   * Only the admin procedures. A USER is *supposed* to get through a
   * `protectedRouter` gate, so sweeping those here would run every resolver in
   * the app against a prisma that refuses - testing nothing and failing
   * everywhere.
   */
  it.each(pathsOfClass("admin"))("is rejected by %s", async (path) => {
    await expectGateRejection(buildSession(Permission.USER), path);
  });
});

/**
 * The Community tier of every `community.*` procedure, and what each tier does
 * with account standing (SCRUM-803).
 *
 * `PROCEDURE_AUTHORIZATION` can only say these are `protected`, which is true
 * and not enough: the tier decides who may call a procedure once signed in.
 * This map is checked against the tier middleware each procedure was really
 * built with, the same way the classes above are checked against the gates.
 *
 * **What each tier does with standing (onboarded and terms accepted):**
 *
 *   - `member`    re-reads it on every call and refuses a member who has lost
 *                 it. A handle is claimed once, so a member whose terms went
 *                 stale afterwards used to keep writing.
 *   - `student`   does not read it, **by decision**. A never-onboarded account
 *                 may read the feed through the API although the page guard
 *                 sends it to `/profile/setup`. The reasons are recorded on
 *                 `communityStudentProcedure`. `profiles.create` is
 *                 student-tier and checks standing in the service, because
 *                 claiming a handle is how someone becomes a member.
 *   - `moderator` does not read it either: moderating is platform-admin work,
 *                 and `adminRouter` checks no terms. The note is on
 *                 `communityModeratorProcedure`.
 *
 * Both halves are swept below, so changing the decision means changing a test
 * that says it out loud.
 */
type CommunityTier = "student" | "member" | "moderator";

const COMMUNITY_TIER: Record<string, CommunityTier> = {
  "community.profiles.me": "student",
  "community.profiles.create": "student",
  "community.profiles.handleChoices": "student",
  "community.profiles.byHandle": "member",
  "community.profiles.posts": "member",
  "community.posts.categories": "student",
  "community.posts.list": "student",
  "community.posts.byId": "student",
  "community.posts.create": "member",
  "community.posts.edit": "member",
  "community.posts.delete": "member",
  "community.comments.list": "student",
  "community.comments.create": "member",
  "community.comments.edit": "member",
  "community.comments.delete": "member",
  "community.votes.vote": "member",
  "community.votes.unvote": "member",
  "community.saved.list": "member",
  "community.saved.save": "member",
  "community.saved.unsave": "member",
  "community.reports.create": "member",
  "community.moderation.queue": "moderator",
  "community.moderation.review": "moderator",
  "community.moderation.identify": "moderator",
  "community.moderation.thread": "moderator",
  "community.moderation.suspend": "moderator",
  "community.moderation.unsuspend": "moderator",
};

/**
 * The middleware each tier adds, taken from the exported builders as
 * `gateOf` takes the gates: the last middleware on each builder is the one
 * that tier contributed. The member and moderator tiers both extend the
 * student tier, so the student middleware is on every community procedure, and
 * a procedure's tier is the most specific one it carries.
 */
const lastMiddlewareOf = (builder: unknown) =>
  (builder as ProcedureInternals)._def.middlewares.at(-1);

const STUDENT_TIER = lastMiddlewareOf(communityStudentProcedure);
const MEMBER_TIER = lastMiddlewareOf(communityMemberProcedure);
const MODERATOR_TIER = lastMiddlewareOf(communityModeratorProcedure);

const tierOf = (procedure: ProcedureInternals): CommunityTier | "none" => {
  const middlewares = procedure._def.middlewares;
  if (middlewares.includes(MEMBER_TIER)) {
    return "member";
  }
  if (middlewares.includes(MODERATOR_TIER)) {
    return "moderator";
  }
  return middlewares.includes(STUDENT_TIER) ? "student" : "none";
};

const communityPaths = Object.keys(COMMUNITY_TIER);

const communityPathsOfTier = (wanted: CommunityTier) =>
  communityPaths.filter((path) => COMMUNITY_TIER[path] === wanted);

/** Thrown by any service a sweep below did not expect the call to reach. */
class ReachedPastTheTier extends Error {}

const COMMUNITY_USER = "community-user";

/**
 * A caller with a claimed handle and the given standing.
 *
 * `profiles` is the real `ProfileService`, because `profileRef` and
 * `requireStanding` are what the tiers call. Every other service throws
 * {@link ReachedPastTheTier} on first touch and records the touch. A call that
 * gets that far got through its tier, and a call the tier refused touched
 * nothing.
 */
const invokeCommunity = async (
  path: string,
  options: {
    permission: Permission;
    standing: Partial<AccountStanding>;
    /** Whether a moderator has suspended the caller's profile (SCRUM-786). */
    suspended?: boolean;
  },
) => {
  const profileRepo = new FakeProfileRepository();
  const profile = await profileRepo.insert({
    userId: COMMUNITY_USER,
    handle: "HuskyCommuter",
    handleNormalized: "huskycommuter",
    dateCreated: new Date("2026-01-01T00:00:00.000Z"),
  });
  if (options.suspended) {
    await profileRepo.suspend(profile.id, new Date("2026-12-01T00:00:00.000Z"));
  }
  const host = new FakeCommunityHost().withAccount(
    COMMUNITY_USER,
    options.standing,
  );
  const standingLookups = jest.spyOn(host, "getAccountStanding");

  const touched: string[] = [];
  const refusing = (name: string) =>
    new Proxy(
      {},
      {
        get: (_target, property) => {
          touched.push(`${name}.${String(property)}`);
          throw new ReachedPastTheTier(`reached ${name}.${String(property)}`);
        },
      },
    );
  const community = {
    profiles: new ProfileService(profileRepo, host),
    posts: refusing("posts"),
    comments: refusing("comments"),
    votes: refusing("votes"),
    saved: refusing("saved"),
    reports: refusing("reports"),
    moderation: refusing("moderation"),
    budgets: refusing("budgets"),
  } as unknown as CommunityServices;

  const caller = appRouter.createCaller({
    req: undefined,
    res: undefined,
    session: {
      expires: "2099-01-01T00:00:00.000Z",
      user: {
        id: COMMUNITY_USER,
        isOnboarded: options.standing.isOnboarded ?? true,
        tutorialCompleted: true,
        permission: options.permission,
      },
    },
    prisma: refusingPrisma().prisma,
    sesClient: { send: jest.fn() },
    community,
  } as unknown as Context);

  const procedure = path
    .replace(/^community\./, "")
    .split(".")
    .reduce<Record<string, unknown>>(
      (node, key) => node[key] as Record<string, unknown>,
      caller.community as unknown as Record<string, unknown>,
    ) as unknown as (input?: unknown) => Promise<unknown>;

  return { call: () => procedure(undefined), touched, standingLookups };
};

/**
 * Whether a call got through its tier.
 *
 * Called with no input, a procedure that got through is in one of three
 * states: it resolved, its input schema refused it (`.input()` runs after the
 * tier), or its handler reached a service. Anything else, FORBIDDEN above all,
 * means the tier stopped it.
 */
const settle = async (call: () => Promise<unknown>) => {
  try {
    await call();
    return "resolved";
  } catch (error) {
    const { code, cause } = error as { code?: string; cause?: unknown };
    if (code === "BAD_REQUEST" || cause instanceof ReachedPastTheTier) {
      return "passed-tier";
    }
    return code ?? "unknown";
  }
};

describe("COMMUNITY_TIER", () => {
  it("names a tier for every community procedure, and no other", () => {
    expect(communityPaths.slice().sort()).toEqual(
      classifiedPaths.filter((path) => path.startsWith("community.")).sort(),
    );
  });

  it("can tell the three tiers apart", () => {
    expect(new Set([STUDENT_TIER, MEMBER_TIER, MODERATOR_TIER]).size).toBe(3);
  });

  it.each(communityPaths)("builds %s with the tier its row names", (path) => {
    expect(tierOf(routerProcedures()[path]!)).toBe(COMMUNITY_TIER[path]);
  });
});

describe("a member who has lost their standing", () => {
  /*
   * Every member-tier procedure, reads included, with no exceptions list. Called
   * with no input, so FORBIDDEN rather than BAD_REQUEST also pins that the
   * check runs before `.input()`, and an empty `touched` pins that it runs
   * before a budget is claimed.
   */
  describe.each([
    ["stale terms", { termsAccepted: false }, "Accept the terms of use first."],
    [
      "never onboarded",
      { isOnboarded: false },
      "Finish setting up your profile first.",
    ],
  ])("(%s)", (_label, standing, message) => {
    it.each(communityPathsOfTier("member"))(
      "is refused by %s, readably, before anything is touched",
      async (path) => {
        const { call, touched } = await invokeCommunity(path, {
          permission: Permission.USER,
          standing,
        });

        await expect(call()).rejects.toMatchObject({
          code: "FORBIDDEN",
          message,
        });
        expect(touched).toEqual([]);
      },
    );
  });

  it.each(communityPathsOfTier("member"))(
    "is let through %s once in good standing",
    async (path) => {
      // The control for the sweep above: the same caller in good standing
      // gets past the tier, so the refusal there is the standing's.
      const { call } = await invokeCommunity(path, {
        permission: Permission.USER,
        standing: {},
      });

      expect(await settle(call)).not.toBe("FORBIDDEN");
    },
  );
});

/**
 * SCRUM-786: a member a moderator has suspended.
 *
 * Every member-tier procedure, reads included, refuses them with the
 * suspension's own message, before input parsing and before a budget claim.
 * The student tier still lets them read. A suspended ADMIN does not moderate
 * either, because a suspension is a decision about the profile.
 */
describe("a member whose profile is suspended", () => {
  it.each(communityPathsOfTier("member"))(
    "is refused by %s, readably, before anything is touched",
    async (path) => {
      const { call, touched } = await invokeCommunity(path, {
        permission: Permission.USER,
        standing: {},
        suspended: true,
      });

      await expect(call()).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: "Your community account is suspended.",
      });
      expect(touched).toEqual([]);
    },
  );

  it.each(communityPathsOfTier("student"))(
    "still gets through %s's tier",
    async (path) => {
      const { call } = await invokeCommunity(path, {
        permission: Permission.USER,
        standing: {},
        suspended: true,
      });

      expect(["resolved", "passed-tier"]).toContain(await settle(call));
    },
  );

  it.each(communityPathsOfTier("moderator"))(
    "is refused by %s even as an ADMIN",
    async (path) => {
      const { call, touched } = await invokeCommunity(path, {
        permission: Permission.ADMIN,
        standing: {},
        suspended: true,
      });

      await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(touched).toEqual([]);
    },
  );
});

describe("the recorded decision: tiers that do not read standing", () => {
  const NO_STANDING = { isOnboarded: false, termsAccepted: false };

  it.each(communityPathsOfTier("student"))(
    "lets a never-onboarded caller with stale terms through %s's tier",
    async (path) => {
      const { call, standingLookups } = await invokeCommunity(path, {
        permission: Permission.USER,
        standing: NO_STANDING,
      });

      expect(["resolved", "passed-tier"]).toContain(await settle(call));
      // `profiles.create` reads standing in its service, after parsing input;
      // with no input it never gets there. No student-tier *tier* reads it.
      expect(standingLookups).not.toHaveBeenCalled();
    },
  );

  it.each(communityPathsOfTier("moderator"))(
    "lets a moderator with stale terms through %s's tier",
    async (path) => {
      const { call, standingLookups } = await invokeCommunity(path, {
        permission: Permission.ADMIN,
        standing: { termsAccepted: false },
      });

      expect(["resolved", "passed-tier"]).toContain(await settle(call));
      expect(standingLookups).not.toHaveBeenCalled();
    },
  );
});
