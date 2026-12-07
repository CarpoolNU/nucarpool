/**
 * `/sign-in` honours the return path a page guard attached (SCRUM-812).
 *
 * Here rather than beside the route, because a file under `src/pages/` is also
 * a URL; see `safetyPage.test.tsx`.
 *
 * Both halves are driven: `getServerSideProps`, which validates
 * `?callbackUrl=` and redirects a visitor who is already signed in, and the
 * page, which hands the validated value to NextAuth's `signIn`. Neither half
 * alone proves the shared link survives sign-in. The validator's own edge
 * cases are in `utils/signInReturnPath.test.ts`; the hostile values here only
 * prove the page goes through it.
 *
 * The Header is stubbed because it is not what is under test, and the real one
 * reaches tRPC. The NextAuth options are stubbed because importing the real
 * ones loads Prisma and the server environment.
 */
import type { GetServerSidePropsContext } from "next";
import type { Session } from "next-auth";
import { getServerSession } from "next-auth";
import { fireEvent, render, screen } from "@testing-library/react";
import SignIn, { getServerSideProps } from "../pages/sign-in";
import { nextAuthSpies, resetNextAuthSpies } from "../testing/nextAuthStub";

jest.mock("next-auth/react", () =>
  require("../testing/nextAuthStub").buildNextAuthMock({
    status: "unauthenticated",
  }),
);
jest.mock("next-auth", () => ({ getServerSession: jest.fn() }));
jest.mock("../pages/api/auth/[...nextauth]", () => ({ authOptions: {} }));
jest.mock("./Header", () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock("../utils/mixpanel", () => ({ trackEvent: jest.fn() }));

const readSession = jest.mocked(getServerSession);

const POST = "/community/clx123abc";

const contextWithQuery = (query: Record<string, string | string[]>) =>
  ({
    req: {},
    res: {},
    query,
  }) as unknown as GetServerSidePropsContext;

const sessionFor = (isOnboarded: boolean): Session =>
  ({
    user: { id: "user-1", isOnboarded },
    expires: "2099-01-01T00:00:00.000Z",
  }) as unknown as Session;

beforeEach(() => {
  readSession.mockReset();
  resetNextAuthSpies();
});

describe("sign-in getServerSideProps, signed out", () => {
  beforeEach(() => {
    readSession.mockResolvedValue(null);
  });

  it("passes a same-origin callbackUrl through to the page", async () => {
    await expect(
      getServerSideProps(contextWithQuery({ callbackUrl: POST })),
    ).resolves.toEqual({ props: { callbackUrl: POST } });
  });

  it("defaults to / with no callbackUrl", async () => {
    await expect(getServerSideProps(contextWithQuery({}))).resolves.toEqual({
      props: { callbackUrl: "/" },
    });
  });

  it.each([
    ["an absolute URL", "https://evil.example/community/abc"],
    ["a protocol-relative URL", "//evil.example"],
    ["a backslashed host", "/\\evil.example"],
  ])("ignores %s and falls back to /", async (_what, callbackUrl) => {
    await expect(
      getServerSideProps(contextWithQuery({ callbackUrl })),
    ).resolves.toEqual({ props: { callbackUrl: "/" } });
  });

  it("ignores a repeated callbackUrl rather than picking one", async () => {
    await expect(
      getServerSideProps(
        contextWithQuery({ callbackUrl: [POST, "https://evil.example"] }),
      ),
    ).resolves.toEqual({ props: { callbackUrl: "/" } });
  });
});

describe("sign-in getServerSideProps, already signed in", () => {
  it("sends an onboarded visitor straight to the callbackUrl", async () => {
    readSession.mockResolvedValue(sessionFor(true));

    await expect(
      getServerSideProps(contextWithQuery({ callbackUrl: POST })),
    ).resolves.toEqual({ redirect: { destination: POST, permanent: false } });
  });

  it("sends an onboarded visitor to / for a foreign callbackUrl", async () => {
    readSession.mockResolvedValue(sessionFor(true));

    await expect(
      getServerSideProps(
        contextWithQuery({ callbackUrl: "https://evil.example" }),
      ),
    ).resolves.toEqual({ redirect: { destination: "/", permanent: false } });
  });

  it("still sends a visitor who is not onboarded to setup", async () => {
    readSession.mockResolvedValue(sessionFor(false));

    await expect(
      getServerSideProps(contextWithQuery({ callbackUrl: POST })),
    ).resolves.toEqual({
      redirect: { destination: "/profile/setup", permanent: false },
    });
  });
});

describe("the sign-in page", () => {
  it("hands its callbackUrl to NextAuth on Northeastern sign-in", () => {
    render(<SignIn callbackUrl={POST} />);

    fireEvent.click(
      screen.getByRole("button", { name: /sign in with northeastern/i }),
    );

    expect(nextAuthSpies().signIn).toHaveBeenCalledTimes(1);
    expect(nextAuthSpies().signIn).toHaveBeenCalledWith("azure-ad", {
      callbackUrl: POST,
    });
  });
});
