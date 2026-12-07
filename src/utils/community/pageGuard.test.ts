/**
 * `communityPageGuard`'s four outcomes, and the order it reaches them in, and
 * that a signed-out visitor's sign-in link remembers the page (SCRUM-812).
 *
 * The flag and the session are both stubbed at the module boundary, so this
 * drives the exported guard itself, with no factory needed for testing.
 * `browserEnv` is replaced by an object with a getter so each test can choose
 * the flag. The getter reads the `mock`-prefixed variable when the guard
 * calls it, not when the mock is built.
 */
import type { GetServerSidePropsContext } from "next";
import type { Session } from "next-auth";
import { getServerSession } from "next-auth";
import { communityPageGuard } from "./pageGuard";

let mockCommunityEnabled = false;

jest.mock("../env/browser", () => ({
  browserEnv: {
    get NEXT_PUBLIC_COMMUNITY_ENABLED() {
      return mockCommunityEnabled;
    },
  },
}));

/** A marker object, so the test can check that this is the one passed through. */
const mockAuthOptions = { marker: "authOptions" };
jest.mock("../../pages/api/auth/[...nextauth]", () => ({
  get authOptions() {
    return mockAuthOptions;
  },
}));
jest.mock("next-auth", () => ({ getServerSession: jest.fn() }));

const readSession = jest.mocked(getServerSession);

/** The URL a shared link points at, as Next hands it to the guard. */
const REQUESTED = "/community/clx123abc";

const contextFor = (resolvedUrl: string) =>
  ({
    req: { marker: "req" },
    res: { marker: "res" },
    resolvedUrl,
  }) as unknown as GetServerSidePropsContext;

const context = contextFor(REQUESTED);

/** `/sign-in`, carrying `REQUESTED` back as its return path (SCRUM-812). */
const SIGN_IN_FOR_REQUESTED = `/sign-in?callbackUrl=${encodeURIComponent(REQUESTED)}`;

const sessionFor = (isOnboarded: boolean): Session =>
  ({
    user: { id: "user-1", isOnboarded },
    expires: "2099-01-01T00:00:00.000Z",
  }) as unknown as Session;

const SIGNED_OUT = null;
const ONBOARDED = sessionFor(true);
const NOT_ONBOARDED = sessionFor(false);

beforeEach(() => {
  readSession.mockReset();
});

describe("communityPageGuard while Community is off", () => {
  beforeEach(() => {
    mockCommunityEnabled = false;
  });

  /*
   * Each case stubs a session the guard must never read. If the guard did
   * read it, the signed-out case would redirect to `/sign-in` and the
   * not-onboarded case to `/profile/setup`. Both of those show the route
   * exists, so they would fail here as well as on the call count.
   */
  it.each([
    ["a signed-out visitor", SIGNED_OUT],
    ["a signed-in, onboarded user", ONBOARDED],
    ["a signed-in user who is not onboarded", NOT_ONBOARDED],
  ])("is a 404 for %s, without reading the session", async (_who, session) => {
    readSession.mockResolvedValue(session);

    await expect(communityPageGuard(context)).resolves.toEqual({
      notFound: true,
    });
    expect(readSession).not.toHaveBeenCalled();
  });
});

describe("communityPageGuard while Community is on", () => {
  beforeEach(() => {
    mockCommunityEnabled = true;
  });

  it("sends a signed-out visitor to sign in, carrying the page they asked for", async () => {
    readSession.mockResolvedValue(SIGNED_OUT);

    await expect(communityPageGuard(context)).resolves.toEqual({
      redirect: { destination: SIGN_IN_FOR_REQUESTED, permanent: false },
    });
  });

  it("carries the requested page's own query too", async () => {
    readSession.mockResolvedValue(SIGNED_OUT);

    const requested = "/community/search?q=ride";
    const result = await communityPageGuard(contextFor(requested));

    expect(result).toEqual({
      redirect: {
        destination: `/sign-in?callbackUrl=${encodeURIComponent(requested)}`,
        permanent: false,
      },
    });
  });

  it("treats a session with no user as signed out", async () => {
    readSession.mockResolvedValue({
      expires: "2099-01-01T00:00:00.000Z",
    } as Session);

    await expect(communityPageGuard(context)).resolves.toEqual({
      redirect: { destination: SIGN_IN_FOR_REQUESTED, permanent: false },
    });
  });

  /*
   * The onboarding redirect is deliberately not given a return path: setup is
   * its own multi-step flow, and carrying a destination through it is a
   * separate change from this one.
   */

  it("sends a user who is not onboarded to finish setup", async () => {
    readSession.mockResolvedValue(NOT_ONBOARDED);

    await expect(communityPageGuard(context)).resolves.toEqual({
      redirect: { destination: "/profile/setup", permanent: false },
    });
  });

  it("renders the page for a signed-in, onboarded user", async () => {
    readSession.mockResolvedValue(ONBOARDED);

    await expect(communityPageGuard(context)).resolves.toEqual({ props: {} });
  });

  it("reads the session from this request with the app's auth options", async () => {
    readSession.mockResolvedValue(ONBOARDED);

    await communityPageGuard(context);

    expect(readSession).toHaveBeenCalledTimes(1);
    expect(readSession).toHaveBeenCalledWith(
      context.req,
      context.res,
      mockAuthOptions,
    );
  });
});

/**
 * Campaign tags on a Community link (SCRUM-823).
 *
 * Next hands the guard the tags twice: inside `resolvedUrl`, which is the
 * whole requested URL, and in `query`, already decoded and merged with the
 * route's own parameters. These contexts are shaped that way. The signed-out
 * link keeps the nested copy `signInPathFor` puts inside `callbackUrl` and
 * gains a top-level one beside it; the comment in the guard says why both.
 */
describe("communityPageGuard carrying campaign tags", () => {
  beforeEach(() => {
    mockCommunityEnabled = true;
  });

  const TAGGED = `${REQUESTED}?utm_source=flyer&utm_campaign=s27`;

  const taggedContext = (
    resolvedUrl: string,
    query: Record<string, string | string[]>,
  ) =>
    ({
      req: { marker: "req" },
      res: { marker: "res" },
      resolvedUrl,
      query: { postId: "clx123abc", ...query },
    }) as unknown as GetServerSidePropsContext;

  const tagged = taggedContext(TAGGED, {
    utm_source: "flyer",
    utm_campaign: "s27",
  });

  it("keeps callbackUrl and adds the tags at the top level for a signed-out visitor", async () => {
    readSession.mockResolvedValue(SIGNED_OUT);

    const result = await communityPageGuard(tagged);

    expect(result).toEqual({
      redirect: {
        destination: `/sign-in?callbackUrl=${encodeURIComponent(TAGGED)}&utm_source=flyer&utm_campaign=s27`,
        permanent: false,
      },
    });

    const url = new URL(
      (result as { redirect: { destination: string } }).redirect.destination,
      "http://localhost",
    );
    expect([...url.searchParams.keys()]).toEqual([
      "callbackUrl",
      "utm_source",
      "utm_campaign",
    ]);
    // The return path is still the whole page that was asked for.
    expect(url.searchParams.get("callbackUrl")).toBe(TAGGED);
  });

  it("carries the tags to setup for a user who is not onboarded", async () => {
    readSession.mockResolvedValue(NOT_ONBOARDED);

    await expect(communityPageGuard(tagged)).resolves.toEqual({
      redirect: {
        destination: "/profile/setup?utm_source=flyer&utm_campaign=s27",
        permanent: false,
      },
    });
  });

  it("does not carry the route's own parameter", async () => {
    readSession.mockResolvedValue(NOT_ONBOARDED);

    await expect(
      communityPageGuard(taggedContext(REQUESTED, {})),
    ).resolves.toEqual({
      redirect: { destination: "/profile/setup", permanent: false },
    });
  });

  it("renders the page for an onboarded user, tags or not", async () => {
    readSession.mockResolvedValue(ONBOARDED);

    await expect(communityPageGuard(tagged)).resolves.toEqual({ props: {} });
  });

  it("is still a 404 while Community is off, tags or not", async () => {
    mockCommunityEnabled = false;
    readSession.mockResolvedValue(SIGNED_OUT);

    await expect(communityPageGuard(tagged)).resolves.toEqual({
      notFound: true,
    });
  });

  it.each([
    ["an absolute URL", { utm_source: "https://evil.example" }],
    ["a repeated key", { utm_source: ["flyer", "qr"] }],
    ["a CRLF", { utm_source: "flyer\r\nSet-Cookie: x=1" }],
    ["an over-length value", { utm_source: "a".repeat(101) }],
    ["a key off the allow-list", { utm_id: "123", next: "/admin" }],
  ])(
    "adds nothing top-level for %s",
    async (_what, query: Record<string, string | string[]>) => {
      readSession.mockResolvedValue(SIGNED_OUT);

      await expect(
        communityPageGuard(taggedContext(REQUESTED, query)),
      ).resolves.toEqual({
        redirect: { destination: SIGN_IN_FOR_REQUESTED, permanent: false },
      });
    },
  );
});
