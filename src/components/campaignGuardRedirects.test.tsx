/**
 * The page guards on `/`, `/profile` and `/profile/setup` carry campaign tags
 * through every redirect (SCRUM-823).
 *
 * `/sign-in` and the Community guard have their own files,
 * `signInPage.test.tsx` and `utils/community/pageGuard.test.ts`, and are
 * extended there. These three had no guard test at all, so their arms are
 * pinned here with and without tags: the no-tag rows are the regression half,
 * proving each redirect is byte-identical to what it was before.
 *
 * Here rather than beside the routes, because a file under `src/pages/` is
 * also a URL. Only `getServerSideProps` is exercised, so the modules are
 * imported for that export alone, and what their top level reaches is stubbed:
 * the NextAuth options (Prisma and the server environment), and on `/` the
 * Mapbox library plus the two stylesheets the map page and its tutorial
 * import, which Jest cannot parse.
 *
 * The contexts are shaped the way Next builds them: `query` is the decoded
 * query string, with a repeated key as an array.
 */
import type { GetServerSidePropsContext } from "next";
import type { Session } from "next-auth";
import { getServerSession } from "next-auth";
import { getServerSideProps as mapGuard } from "../pages/index";
import { getServerSideProps as profileGuard } from "../pages/profile/index";
import { getServerSideProps as setupGuard } from "../pages/profile/setup";

jest.mock("next-auth", () => ({ getServerSession: jest.fn() }));
jest.mock("../pages/api/auth/[...nextauth]", () => ({ authOptions: {} }));
jest.mock("mapbox-gl", () => ({ __esModule: true, default: {} }));
jest.mock("mapbox-gl/dist/mapbox-gl.css", () => ({}));
jest.mock("driver.js/dist/driver.css", () => ({}));

const readSession = jest.mocked(getServerSession);

type Guard = (context: GetServerSidePropsContext) => Promise<unknown>;

const contextWithQuery = (query: Record<string, string | string[]>) =>
  ({ req: {}, res: {}, query }) as unknown as GetServerSidePropsContext;

const sessionFor = (isOnboarded: boolean): Session =>
  ({
    user: { id: "user-1", isOnboarded },
    expires: "2099-01-01T00:00:00.000Z",
  }) as unknown as Session;

const SIGNED_OUT = null;
const NOT_ONBOARDED = sessionFor(false);
const ONBOARDED = sessionFor(true);

const TAGS = { utm_source: "flyer", utm_campaign: "s27" };
const TAG_QUERY = "?utm_source=flyer&utm_campaign=s27";

const redirectTo = (destination: string) => ({
  redirect: { destination, permanent: false },
});

beforeEach(() => {
  readSession.mockReset();
});

/**
 * Each guard's arms: who is asking, and where the guard sends them. `null`
 * for a destination means the page renders.
 */
const GUARDS: Array<{
  route: string;
  guard: Guard;
  arms: Array<[string, Session | null, string | null]>;
}> = [
  {
    route: "/",
    guard: mapGuard,
    arms: [
      ["a signed-out visitor", SIGNED_OUT, "/sign-in"],
      ["a user who is not onboarded", NOT_ONBOARDED, "/profile/setup"],
      ["an onboarded user", ONBOARDED, null],
    ],
  },
  {
    route: "/profile",
    guard: profileGuard,
    arms: [
      ["a signed-out visitor", SIGNED_OUT, "/sign-in"],
      ["a user who is not onboarded", NOT_ONBOARDED, "/profile/setup"],
      ["an onboarded user", ONBOARDED, null],
    ],
  },
  {
    route: "/profile/setup",
    guard: setupGuard,
    arms: [
      ["a signed-out visitor", SIGNED_OUT, "/sign-in"],
      ["a user who is not onboarded", NOT_ONBOARDED, null],
      ["an onboarded user", ONBOARDED, "/profile"],
    ],
  },
];

describe.each(GUARDS)("the $route guard", ({ guard, arms }) => {
  describe.each(arms)("for %s", (_who, session, destination) => {
    beforeEach(() => {
      readSession.mockResolvedValue(session);
    });

    if (destination === null) {
      it("renders the page, tags or not", async () => {
        await expect(guard(contextWithQuery({}))).resolves.toEqual({
          props: {},
        });
        await expect(guard(contextWithQuery(TAGS))).resolves.toEqual({
          props: {},
        });
      });
      return;
    }

    it(`redirects to exactly ${destination} without tags`, async () => {
      await expect(guard(contextWithQuery({}))).resolves.toEqual(
        redirectTo(destination),
      );
    });

    it("redirects unchanged when the query has only other keys", async () => {
      await expect(
        guard(
          contextWithQuery({ tab: "account", callbackUrl: "/community/x" }),
        ),
      ).resolves.toEqual(redirectTo(destination));
    });

    it(`carries the tags to ${destination}`, async () => {
      await expect(guard(contextWithQuery(TAGS))).resolves.toEqual(
        redirectTo(`${destination}${TAG_QUERY}`),
      );
    });

    it("carries only the allowed tags out of a mixed query", async () => {
      await expect(
        guard(
          contextWithQuery({
            tab: "account",
            utm_id: "123",
            utm_source: "flyer",
            gclid: "abc",
          }),
        ),
      ).resolves.toEqual(redirectTo(`${destination}?utm_source=flyer`));
    });

    it.each([
      ["an absolute URL", { utm_source: "https://evil" }],
      ["a protocol-relative URL", { utm_source: "//evil.example" }],
      ["a repeated key, as utm_source[]= arrives", { utm_source: ["", ""] }],
      ["a repeated key with two values", { utm_source: ["flyer", "qr"] }],
      ["a bracketed key, which Next does not fold", { "utm_source[]": "x" }],
      ["a CRLF", { utm_source: "flyer\r\nSet-Cookie: session=x" }],
      ["an over-length value", { utm_source: "a".repeat(101) }],
      ["an empty value", { utm_source: "" }],
      ["a space", { utm_source: "spring 27" }],
    ])("drops %s", async (_what, query: Record<string, string | string[]>) => {
      await expect(guard(contextWithQuery(query))).resolves.toEqual(
        redirectTo(destination),
      );
    });

    it("keeps a 100-character tag and drops a 101-character one", async () => {
      const max = "a".repeat(100);
      await expect(
        guard(contextWithQuery({ utm_source: max, utm_medium: `${max}b` })),
      ).resolves.toEqual(redirectTo(`${destination}?utm_source=${max}`));
    });
  });
});
