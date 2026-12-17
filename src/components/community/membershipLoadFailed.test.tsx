import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import NewPostPage from "../../pages/community/new";
import ThreadPage from "../../pages/community/[postId]";
import SavedPage from "../../pages/community/saved";
import ProfilePage from "../../pages/community/u/[handle]";
import type { PublicPost } from "../../server/community/content/public";

/**
 * A failed `profiles.me` is not "no handle" (SCRUM-810).
 *
 * **The risk.** Four pages drew the handle gate whenever `me` had no data —
 * `!me.data`, or `isMember` false — which is true of a student without a
 * handle and equally true of a request that failed. So a member on a flaky
 * connection was asked to "Choose a handle" they already have, and the gate
 * offered no way to ask again; the only way out was a reload.
 *
 * **Only `null` is the server saying "no handle".** `undefined` is a request
 * still out, paused offline, or failed, and only the last of those is an
 * error worth drawing. Each page is driven through both: a network failure
 * that must show a retryable error and recover into the member's view, and a
 * resolved `null` that must still show the gate.
 *
 * **The client runs the app's own retry policy**, as in
 * `communityErrorStates.test.tsx`, so "failed" is what a student sees after
 * the policy's retries, not after one attempt.
 */

const fns = {
  me: jest.fn(),
  byId: jest.fn(),
  comments: jest.fn(),
  byHandle: jest.fn(),
  profilePosts: jest.fn(),
  saved: jest.fn(),
};

jest.mock("../../utils/trpc", () =>
  require("../../testing/trpcHarness").buildTrpcMock({
    "community.profiles.me": { query: () => fns.me() },
    "community.posts.byId": { query: () => fns.byId() },
    "community.comments.list": { infiniteQuery: () => fns.comments() },
    "community.profiles.byHandle": { query: () => fns.byHandle() },
    "community.profiles.posts": { infiniteQuery: () => fns.profilePosts() },
    "community.saved.list": { infiniteQuery: () => fns.saved() },
    // Rendered by the pages and their rows, never called here.
    "community.posts.list": { inertQuery: true },
    "community.posts.categories": { inertQuery: true },
    "community.posts.create": { inertMutation: true },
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

/** A request that never reached the server, as Chromium words it. */
const networkError = () => new Error("Failed to fetch");

const MEMBER = { handle: "viewer", memberSince: "2026-10" };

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

/** The gate's heading, whatever the page asked it to say after "to". */
const gateHeading = () =>
  screen.queryByRole("heading", { name: /^Choose a handle to/ });

beforeEach(() => {
  for (const fn of Object.values(fns)) fn.mockReset();
  fns.byId.mockResolvedValue(POST);
  fns.comments.mockResolvedValue({ comments: [], nextCursor: null });
  fns.byHandle.mockResolvedValue({ handle: "avery", memberSince: "2026-09" });
  fns.profilePosts.mockResolvedValue({ posts: [], nextCursor: null });
  fns.saved.mockResolvedValue({ posts: [], nextCursor: null });
});

/**
 * Each page, with what a member sees there once `me` arrives — the thing that
 * proves Try again recovered into the member's view rather than the gate.
 */
const PAGES: Array<{
  name: string;
  query: Record<string, string>;
  ui: () => ReactElement;
  memberView: () => Promise<unknown>;
}> = [
  {
    name: "the composer",
    query: {},
    ui: () => <NewPostPage />,
    memberView: () => screen.findByRole("heading", { name: "Write a post" }),
  },
  {
    name: "a thread",
    query: { postId: "post-1" },
    ui: () => <ThreadPage />,
    memberView: () => screen.findByRole("button", { name: "Post reply" }),
  },
  {
    name: "the saved list",
    query: {},
    ui: () => <SavedPage />,
    memberView: () => screen.findByText("Nothing saved yet"),
  },
  {
    name: "a profile",
    query: { handle: "avery" },
    ui: () => <ProfilePage />,
    memberView: () => screen.findByRole("heading", { name: "avery" }),
  },
];

describe.each(PAGES)("$name", ({ query, ui, memberView }) => {
  beforeEach(() => {
    mockRouter.query = query;
  });

  it("does not ask a member for a handle when profiles.me fails, and recovers on Try again", async () => {
    fns.me.mockRejectedValue(networkError());

    renderPage(ui());

    expect(await screen.findByText("Couldn't check your handle")).toBeVisible();
    // The connection copy, not the browser's "Failed to fetch".
    expect(
      screen.getByText(
        "Couldn't reach CarpoolNU — check your connection and try again.",
      ),
    ).toBeVisible();
    expect(gateHeading()).toBeNull();
    // The first attempt and the policy's three retries.
    expect(fns.me).toHaveBeenCalledTimes(4);

    fns.me.mockResolvedValue(MEMBER);
    // The thread's own Try again belongs to the post, which loaded; the only
    // one on screen is the membership check's.
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(await memberView()).toBeVisible();
    await waitFor(() =>
      expect(screen.queryByText("Couldn't check your handle")).toBeNull(),
    );
    expect(gateHeading()).toBeNull();
  });

  it("still shows the gate to a student the server says has no handle", async () => {
    fns.me.mockResolvedValue(null);

    renderPage(ui());

    await waitFor(() => expect(gateHeading()).not.toBeNull());
    expect(screen.queryByText("Couldn't check your handle")).toBeNull();
  });
});

describe("a thread, while profiles.me is still out", () => {
  it("shows the post without the gate", async () => {
    // Held, so the thread renders with `me` in flight. The gate used to draw
    // here too, for the same `!isMember` reason, and flashed at every member
    // until the query landed.
    mockRouter.query = { postId: "post-1" };
    fns.me.mockReturnValue(new Promise(() => undefined));

    renderPage(<ThreadPage />);

    expect(await screen.findByText(POST.title)).toBeVisible();
    expect(gateHeading()).toBeNull();
    expect(screen.queryByText("Couldn't check your handle")).toBeNull();
  });
});
