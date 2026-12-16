import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import ProfilePage from "../../pages/community/u/[handle]";
import ThreadPage from "../../pages/community/[postId]";
import SearchPage from "../../pages/community/search";
import type { PublicPost } from "../../server/community/content/public";

/**
 * A thread or profile that fails to load says so, and only NOT_FOUND says the
 * content is gone (SCRUM-792). A search refused by its budget says so at once,
 * without retrying (SCRUM-809).
 *
 * **The risk.** Both pages rendered their "isn't available" refusal for *any*
 * error and switched retries off. The server sends NOT_FOUND for a post that
 * was deleted, hidden, or behind a block, and that copy is right for it. But a
 * dropped request on a phone or a 500 got the same copy: content that was
 * still there was reported as removed, with no way to ask again.
 *
 * **The client runs the app's own retry policy**, taken through
 * `requireActual` past this file's mock of the module, so "a 500 is retried
 * and NOT_FOUND and TOO_MANY_REQUESTS are not" is the real rule rather than a
 * test-local one. Only
 * `retryDelay` is changed, so the three retries are not seven seconds of
 * backoff.
 */

const fns = {
  me: jest.fn(),
  byId: jest.fn(),
  comments: jest.fn(),
  byHandle: jest.fn(),
  profilePosts: jest.fn(),
  list: jest.fn(),
};

jest.mock("../../utils/trpc", () =>
  require("../../testing/trpcHarness").buildTrpcMock({
    "community.profiles.me": { query: () => fns.me() },
    "community.posts.byId": { query: () => fns.byId() },
    "community.comments.list": { infiniteQuery: () => fns.comments() },
    "community.profiles.byHandle": { query: () => fns.byHandle() },
    "community.profiles.posts": { infiniteQuery: () => fns.profilePosts() },
    "community.posts.list": { infiniteQuery: () => fns.list() },
    // Rendered by the thread, the search page and the rows, never called here.
    "community.posts.categories": { inertQuery: true },
    "community.posts.edit": { inertMutation: true },
    "community.posts.delete": { inertMutation: true },
    "community.comments.create": { inertMutation: true },
    "community.comments.edit": { inertMutation: true },
    "community.comments.delete": { inertMutation: true },
    "community.votes.vote": { inertMutation: true },
    "community.votes.unvote": { inertMutation: true },
    "community.saved.save": { inertMutation: true },
    "community.saved.unsave": { inertMutation: true },
    "community.reports.create": { inertMutation: true },
    "community.profiles.create": { inertMutation: true },
    "community.profiles.handleChoices": { inertQuery: true },
  }),
);

const mockRouter = {
  query: {} as Record<string, string>,
  pathname: "/community",
  asPath: "/community",
  isReady: true,
  push: jest.fn(),
  replace: jest.fn(),
  // `CommunityShell` subscribes to `routeChangeStart` to save its scroll
  // position (SCRUM-798). Inert here: no case navigates.
  events: { on: jest.fn(), off: jest.fn(), emit: jest.fn() },
};
jest.mock("next/router", () => ({ useRouter: () => mockRouter }));

// `CommunityShell` renders the app header, which is not what this suite is about.
jest.mock("../Header", () => ({ __esModule: true, default: () => null }));

// The pages' `getServerSideProps`, stubbed as `communityRemount.test.tsx` does.
jest.mock("../../pages/api/auth/[...nextauth]", () => ({ authOptions: {} }));
jest.mock("next-auth", () => ({ getServerSession: jest.fn() }));

const { defaultQueryOptions } = jest.requireActual("../../utils/trpc");

/** A tRPC-shaped failure, as the client hands it to the query. */
const trpcError = (code: string, message: string) =>
  Object.assign(new Error(message), { data: { code } });

/** A request that never reached the server: no `data`, so no code. */
const networkError = () => new Error("Failed to fetch");

const POST: PublicPost = {
  id: "post-1",
  title: "Rides to Kendall on Mondays",
  content: "Leaving Huntington at 8.",
  categorySlug: "rides",
  categoryName: "Rides",
  author: { handle: "avery" },
  voteCount: 3,
  commentCount: 0,
  viewerHasVoted: false,
  viewerHasSaved: false,
  viewerIsAuthor: false,
  dateCreated: new Date("2026-11-30T15:00:00Z"),
  edited: false,
};

const renderPage = (ui: ReactElement) => {
  const client = new QueryClient({
    defaultOptions: { queries: { ...defaultQueryOptions, retryDelay: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
};

beforeEach(() => {
  for (const fn of Object.values(fns)) fn.mockReset();
  fns.me.mockResolvedValue({ handle: "viewer", memberSince: "2026-10" });
  fns.comments.mockResolvedValue({ comments: [], nextCursor: null });
  fns.profilePosts.mockResolvedValue({ posts: [], nextCursor: null });
});

describe("a thread that fails to load", () => {
  beforeEach(() => {
    mockRouter.query = { postId: "post-1" };
  });

  it("says the post isn't available on NOT_FOUND, without retrying", async () => {
    fns.byId.mockRejectedValue(trpcError("NOT_FOUND", "Post not found"));

    renderPage(<ThreadPage />);

    expect(await screen.findByText("This post isn't available")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(fns.byId).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a 500", () => trpcError("INTERNAL_SERVER_ERROR", "Something went wrong")],
    ["a dropped connection", networkError],
  ])(
    "does not call %s a removal, and loads the post on Try again",
    async (_label, failure) => {
      fns.byId.mockRejectedValue(failure());

      renderPage(<ThreadPage />);

      const retry = await screen.findByRole("button", { name: "Try again" });
      expect(screen.getByText("Couldn't load this post")).toBeVisible();
      expect(screen.queryByText("This post isn't available")).toBeNull();
      // The first attempt and the policy's three retries.
      expect(fns.byId).toHaveBeenCalledTimes(4);

      fns.byId.mockResolvedValue(POST);
      await userEvent.click(retry);

      expect(await screen.findByText(POST.title)).toBeVisible();
    },
  );
});

describe("a profile that fails to load", () => {
  beforeEach(() => {
    mockRouter.query = { handle: "avery" };
  });

  it("says no one is posting under the handle on NOT_FOUND, without retrying", async () => {
    fns.byHandle.mockRejectedValue(trpcError("NOT_FOUND", "No such handle"));

    renderPage(<ProfilePage />);

    expect(
      await screen.findByText("This profile isn't available"),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(fns.byHandle).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a 500", () => trpcError("INTERNAL_SERVER_ERROR", "Something went wrong")],
    ["a dropped connection", networkError],
  ])(
    "does not call %s a missing handle, and loads the profile on Try again",
    async (_label, failure) => {
      fns.byHandle.mockRejectedValue(failure());

      renderPage(<ProfilePage />);

      const retry = await screen.findByRole("button", { name: "Try again" });
      expect(screen.getByText("Couldn't load this profile")).toBeVisible();
      expect(screen.queryByText("This profile isn't available")).toBeNull();
      expect(fns.byHandle).toHaveBeenCalledTimes(4);

      fns.byHandle.mockResolvedValue({
        handle: "avery",
        memberSince: "2026-09",
      });
      await userEvent.click(retry);

      expect(
        await screen.findByRole("heading", { name: "avery" }),
      ).toBeVisible();
      await waitFor(() =>
        expect(screen.queryByText("Couldn't load this profile")).toBeNull(),
      );
    },
  );
});

describe("a search refused by the budget", () => {
  beforeEach(() => {
    mockRouter.query = { q: "parking" };
  });

  // SCRUM-809. A search is the one budgeted *query*, and the retry policy was
  // written when only mutations could be refused this way: TOO_MANY_REQUESTS
  // was retried three times, each attempt refused again, before the reader was
  // told anything.
  it("says why at once, without retrying into the same refusal", async () => {
    fns.list.mockRejectedValue(
      trpcError(
        "TOO_MANY_REQUESTS",
        "You're doing that too often. Try again in an hour.",
      ),
    );

    renderPage(<SearchPage />);

    expect(await screen.findByText("This search didn't run")).toBeVisible();
    expect(
      screen.getByText("You're doing that too often. Try again in an hour."),
    ).toBeVisible();
    expect(screen.queryByText(/Nothing matches/)).toBeNull();
    expect(fns.list).toHaveBeenCalledTimes(1);
  });
});
