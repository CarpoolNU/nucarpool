import type { Session } from "next-auth";
import { integrationPrisma } from "../../../testing/integrationDatabase";
import { authOptions } from "../../../pages/api/auth/[...nextauth]";
import type { Context } from "../context";
import { appRouter } from "../index";

/**
 * `User.communityIntroSeenAt` and its two writers, against a real MySQL
 * (SCRUM-862).
 *
 * The behaviour under test is a conditional write, and a mocked `ctx.prisma`
 * cannot check one. Whether the `communityIntroSeenAt: null` predicate keeps
 * the first timestamp, whether the `WHERE id` keeps the write on the caller's
 * own row, and whether the batch transaction leaves both columns set are all
 * properties of the query the database actually runs.
 *
 * **Needs a real MySQL** and runs only through `yarn test:db`. Fixtures are
 * built per test: `jest.integration.setupAfterEnv.js` truncates every table
 * before each one.
 */

/**
 * `NEXT_PUBLIC_COMMUNITY_ENABLED` as a getter over state held in the factory,
 * so one file can run the procedures as both a flag-on and a flag-off build.
 * The same pattern as `WelcomeTutorial.test.tsx`, which explains the getter.
 */
jest.mock("../../../utils/env/browser", () => {
  const actual = jest.requireActual("../../../utils/env/browser");
  let enabled = false;
  const browserEnv = { ...actual.browserEnv };
  Object.defineProperty(browserEnv, "NEXT_PUBLIC_COMMUNITY_ENABLED", {
    get: () => enabled,
  });
  return {
    ...actual,
    browserEnv,
    __setCommunityEnabled: (value: boolean) => {
      enabled = value;
    },
  };
});

const setCommunityEnabled = (value: boolean) =>
  (
    jest.requireMock("../../../utils/env/browser") as {
      __setCommunityEnabled: (value: boolean) => void;
    }
  ).__setCommunityEnabled(value);

const prisma = integrationPrisma();

const sessionFor = (id: string): Session =>
  ({
    expires: new Date(Date.now() + 60_000).toISOString(),
    user: { id, isOnboarded: true, tutorialCompleted: true },
  }) as unknown as Session;

const callerFor = (userId: string) =>
  appRouter.createCaller({
    req: undefined,
    res: undefined,
    session: sessionFor(userId),
    prisma,
    sesClient: { send: jest.fn() },
  } as unknown as Context);

const seedUser = (name: string, data: Record<string, unknown> = {}) =>
  prisma.user.create({
    data: {
      name,
      email: `${name.toLowerCase()}@northeastern.edu`,
      isOnboarded: true,
      ...data,
    },
  });

const seenAt = async (id: string) =>
  (
    await prisma.user.findUniqueOrThrow({
      where: { id },
      select: { communityIntroSeenAt: true },
    })
  ).communityIntroSeenAt;

afterEach(() => {
  setCommunityEnabled(false);
});

describe("user.completeCommunityIntro on a flag-on build", () => {
  beforeEach(() => setCommunityEnabled(true));

  it("stamps the caller's row and no one else's", async () => {
    const ada = await seedUser("Ada", { tutorialCompleted: true });
    const grace = await seedUser("Grace", { tutorialCompleted: true });

    const result = await callerFor(ada.id).user.completeCommunityIntro();

    expect(result).toEqual({ stamped: true });
    expect(await seenAt(ada.id)).toBeInstanceOf(Date);
    expect(await seenAt(grace.id)).toBeNull();
  });

  it("is idempotent: a second call does not move the first timestamp", async () => {
    const ada = await seedUser("Ada", { tutorialCompleted: true });
    const caller = callerFor(ada.id);

    await caller.user.completeCommunityIntro();
    const first = await seenAt(ada.id);
    // Long enough that a re-stamp would land on a different millisecond of
    // the DATETIME(3) column.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await caller.user.completeCommunityIntro();

    expect(second).toEqual({ stamped: false });
    expect(first).toBeInstanceOf(Date);
    expect((await seenAt(ada.id))?.getTime()).toBe(first?.getTime());
  });

  it("leaves a different user's existing stamp exactly as it was", async () => {
    const earlier = new Date("2026-12-01T12:00:00.000Z");
    const ada = await seedUser("Ada", { tutorialCompleted: true });
    const grace = await seedUser("Grace", {
      tutorialCompleted: true,
      communityIntroSeenAt: earlier,
    });

    await callerFor(ada.id).user.completeCommunityIntro();

    expect((await seenAt(grace.id))?.getTime()).toBe(earlier.getTime());
  });
});

describe("user.completeCommunityIntro on a flag-off build", () => {
  it("writes nothing", async () => {
    const ada = await seedUser("Ada", { tutorialCompleted: true });

    const result = await callerFor(ada.id).user.completeCommunityIntro();

    expect(result).toEqual({ stamped: false });
    expect(await seenAt(ada.id)).toBeNull();
  });
});

describe("user.completeTutorial and the Community introduction", () => {
  it("on a flag-on build, records the introduction along with the tour", async () => {
    setCommunityEnabled(true);
    const ada = await seedUser("Ada");
    const grace = await seedUser("Grace");

    const returned = await callerFor(ada.id).user.completeTutorial();

    expect(returned.tutorialCompleted).toBe(true);
    // The row returned is read after both writes.
    expect(returned.communityIntroSeenAt).toBeInstanceOf(Date);
    expect(await seenAt(ada.id)).toBeInstanceOf(Date);
    expect(await seenAt(grace.id)).toBeNull();
  });

  it("on a flag-on build, does not move an introduction already recorded", async () => {
    setCommunityEnabled(true);
    const earlier = new Date("2026-12-01T12:00:00.000Z");
    const ada = await seedUser("Ada", { communityIntroSeenAt: earlier });

    await callerFor(ada.id).user.completeTutorial();

    expect((await seenAt(ada.id))?.getTime()).toBe(earlier.getTime());
  });

  it("on a flag-off build, finishes the tour and records no introduction, so one is still owed at launch", async () => {
    const ada = await seedUser("Ada");

    const returned = await callerFor(ada.id).user.completeTutorial();

    expect(returned.tutorialCompleted).toBe(true);
    expect(await seenAt(ada.id)).toBeNull();
  });
});

/**
 * The session callback against a row read back from the database, so the
 * column the boolean is derived from is the real one rather than a fixture's
 * idea of it. Sign-in reads `User` through the adapter, which returns the whole
 * row; this is the field the client decides on.
 */
describe("the session's communityIntroSeen", () => {
  const sessionFrom = async (id: string) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id } });
    const session = { expires: "", user: { name: user.name } } as Session;
    return authOptions.callbacks!.session!({
      session,
      user,
    } as unknown as Parameters<
      NonNullable<NonNullable<typeof authOptions.callbacks>["session"]>
    >[0]) as Promise<Session> | Session;
  };

  it("is false for a user never introduced", async () => {
    const ada = await seedUser("Ada", { tutorialCompleted: true });
    const session = await sessionFrom(ada.id);
    expect(session.user?.communityIntroSeen).toBe(false);
  });

  it("is true once the introduction is recorded", async () => {
    setCommunityEnabled(true);
    const ada = await seedUser("Ada", { tutorialCompleted: true });
    await callerFor(ada.id).user.completeCommunityIntro();

    const session = await sessionFrom(ada.id);
    expect(session.user?.communityIntroSeen).toBe(true);
    expect(session.user?.tutorialCompleted).toBe(true);
  });
});
