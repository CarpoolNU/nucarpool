import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import FeedPage from "../../pages/community/index";
import SearchPage from "../../pages/community/search";
import NewPostPage from "../../pages/community/new";
import ThreadPage from "../../pages/community/[postId]";
import SavedPage from "../../pages/community/saved";
import ProfilePage from "../../pages/community/u/[handle]";
import type {
  PublicComment,
  PublicPost,
} from "../../server/community/content/public";

/**
 * What a suspended member is told, on every Community page (SCRUM-844).
 *
 * **The risk.** A suspension (SCRUM-786) was only ever a refusal. `me` said
 * nothing about it, so each page drew its composer, vote, save, Report, Edit
 * and Delete exactly as for any member, and every one of them answered "Your
 * community account is suspended." only once it was used. A reply typed out
 * in full was the way to find out.
 *
 * **Each page is driven with the member suspended, and again not**, so the
 * notice is shown to the one and not to the other, and every absence below
 * has a page that demonstrably finished loading behind it.
 */

const fns = {
  me: jest.fn(),
  list: jest.fn(),
  byId: jest.fn(),
  comments: jest.fn(),
  byHandle: jest.fn(),
  profilePosts: jest.fn(),
  saved: jest.fn(),
};

jest.mock("../../utils/trpc", () =>
  require("../../testing/trpcHarness").buildTrpcMock({
    "community.profiles.me": { query: () => fns.me() },
    "community.posts.list": { infiniteQuery: () => fns.list() },
    "community.posts.byId": { query: () => fns.byId() },
    "community.comments.list": { infiniteQuery: () => fns.comments() },
    "community.profiles.byHandle": { query: () => fns.byHandle() },
    "community.profiles.posts": { infiniteQuery: () => fns.profilePosts() },
    "community.saved.list": { infiniteQuery: () => fns.saved() },
    // Rendered by the pages and their rows, never called here.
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

// As in `membershipLoadFailed.test.tsx`: the header is not what this is about,
// and the pages' `getServerSideProps` loads the NextAuth config.
jest.mock("../Header", () => ({ __esModule: true, default: () => null }));
jest.mock("../../pages/api/auth/[...nextauth]", () => ({ authOptions: {} }));
jest.mock("next-auth", () => ({ getServerSession: jest.fn() }));

const MEMBER = { handle: "viewer", memberSince: "2026-10", suspended: false };
const SUSPENDED = { ...MEMBER, suspended: true };

const NOTICE = "Your community account is suspended.";

/** The viewer's own post, so Edit and Delete would be drawn for a member. */
const POST: PublicPost = {
  id: "post-1",
  title: "Rides to Kendall on Mondays",
  content: "Leaving Huntington at 8.",
  categorySlug: "rides",
  categoryName: "Rides",
  author: { handle: "viewer" },
  voteCount: 3,
  commentCount: 1,
  viewerHasVoted: false,
  viewerHasSaved: false,
  viewerIsAuthor: true,
  dateCreated: new Date("2026-11-30T15:00:00Z"),
  edited: false,
};

/** Somebody else's post, so Report would be drawn for a member. */
const OTHERS_POST: PublicPost = {
  ...POST,
  id: "post-2",
  title: "Garage rates after 4pm",
  author: { handle: "avery" },
  viewerIsAuthor: false,
};

const OWN_REPLY: PublicComment = {
  id: "comment-1",
  content: "Still going on Mondays.",
  author: { handle: "viewer" },
  dateCreated: new Date("2026-11-30T16:00:00Z"),
  edited: false,
  viewerIsAuthor: true,
};

const renderPage = (ui: ReactElement) => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
};

beforeEach(() => {
  for (const fn of Object.values(fns)) fn.mockReset();
  fns.list.mockResolvedValue({ posts: [OTHERS_POST], nextCursor: null });
  fns.byId.mockResolvedValue(POST);
  fns.comments.mockResolvedValue({ comments: [OWN_REPLY], nextCursor: null });
  fns.byHandle.mockResolvedValue({ handle: "avery", memberSince: "2026-09" });
  fns.profilePosts.mockResolvedValue({ posts: [], nextCursor: null });
  fns.saved.mockResolvedValue({ posts: [], nextCursor: null });
});

/**
 * Each page, with what proves it finished loading for a member and for a
 * suspended member, which on the member-only pages are different views.
 */
const PAGES: Array<{
  name: string;
  query: Record<string, string>;
  ui: () => ReactElement;
  memberView: () => Promise<unknown>;
  suspendedView: () => Promise<unknown>;
}> = [
  {
    name: "the feed",
    query: {},
    ui: () => <FeedPage />,
    memberView: () => screen.findByText(OTHERS_POST.title),
    suspendedView: () => screen.findByText(OTHERS_POST.title),
  },
  {
    name: "search",
    query: { q: "garage" },
    ui: () => <SearchPage />,
    memberView: () => screen.findByText(OTHERS_POST.title),
    suspendedView: () => screen.findByText(OTHERS_POST.title),
  },
  {
    name: "the composer",
    query: {},
    ui: () => <NewPostPage />,
    memberView: () => screen.findByRole("textbox", { name: /Title/ }),
    suspendedView: () => screen.findByRole("heading", { name: "Write a post" }),
  },
  {
    name: "a thread",
    query: { postId: "post-1" },
    ui: () => <ThreadPage />,
    memberView: () => screen.findByText(OWN_REPLY.content),
    suspendedView: () => screen.findByText(OWN_REPLY.content),
  },
  {
    name: "the saved list",
    query: {},
    ui: () => <SavedPage />,
    memberView: () => screen.findByText("Nothing saved yet"),
    suspendedView: () => screen.findByRole("heading", { name: "Saved" }),
  },
  {
    name: "a profile",
    query: { handle: "avery" },
    ui: () => <ProfilePage />,
    memberView: () => screen.findByRole("heading", { name: "avery" }),
    suspendedView: () => screen.findByRole("heading", { name: "Profiles" }),
  },
];

describe.each(PAGES)("$name", ({ query, ui, memberView, suspendedView }) => {
  beforeEach(() => {
    mockRouter.query = query;
  });

  it("tells a suspended member before they try to write", async () => {
    fns.me.mockResolvedValue(SUSPENDED);

    renderPage(ui());

    expect(await suspendedView()).toBeVisible();
    expect(screen.getByText(NOTICE)).toBeVisible();
    // Nothing on any page is left for them to type into and have refused.
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(
      screen.queryByRole("button", { name: /^(Post|Post reply)$/ }),
    ).toBeNull();
  });

  it("says nothing about a suspension to a member who is not suspended", async () => {
    fns.me.mockResolvedValue(MEMBER);

    renderPage(ui());

    expect(await memberView()).toBeVisible();
    expect(screen.queryByText(NOTICE)).toBeNull();
  });
});

describe("what a suspended member can still use", () => {
  beforeEach(() => {
    fns.me.mockResolvedValue(SUSPENDED);
  });

  it("leaves the feed readable, with vote and save off and no Report", async () => {
    mockRouter.query = {};
    renderPage(<FeedPage />);

    expect(await screen.findByText(OTHERS_POST.title)).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Upvote, 3 votes" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Save this post" }),
    ).toBeDisabled();
    // The tooltips agree with the notice, rather than offering a handle the
    // member already has (SCRUM-845).
    expect(
      screen.getByRole("button", { name: "Upvote, 3 votes" }),
    ).toHaveAccessibleDescription(NOTICE);
    expect(
      screen.getByRole("button", { name: "Save this post" }),
    ).toHaveAccessibleDescription(NOTICE);
    expect(screen.queryByRole("button", { name: /^Report/ })).toBeNull();
    // A suspended member has a handle, so the handle banner is not for them.
    expect(
      screen.queryByRole("button", { name: "Choose a handle" }),
    ).toBeNull();
  });

  it("takes Edit and Delete off the member's own post and reply, and offers no reply box", async () => {
    mockRouter.query = { postId: "post-1" };
    renderPage(<ThreadPage />);

    expect(await screen.findByText(OWN_REPLY.content)).toBeVisible();
    expect(screen.getByRole("heading", { name: POST.title })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Upvote, 3 votes" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Upvote, 3 votes" }),
    ).toHaveAccessibleDescription(NOTICE);
    expect(
      screen.getByRole("button", { name: "Save this post" }),
    ).toHaveAccessibleDescription(NOTICE);
    expect(
      screen.queryByRole("heading", { name: /^Choose a handle to/ }),
    ).toBeNull();
  });

  it("does not ask for the saved list or a profile, which the server would refuse", async () => {
    mockRouter.query = {};
    const saved = renderPage(<SavedPage />);
    expect(await screen.findByRole("heading", { name: "Saved" })).toBeVisible();
    saved.unmount();

    mockRouter.query = { handle: "avery" };
    renderPage(<ProfilePage />);
    expect(
      await screen.findByRole("heading", { name: "Profiles" }),
    ).toBeVisible();

    // Settled: `me` has answered, so a query gated on it would have started.
    await waitFor(() => expect(fns.me).toHaveBeenCalled());
    expect(fns.saved).not.toHaveBeenCalled();
    expect(fns.byHandle).not.toHaveBeenCalled();
    expect(fns.profilePosts).not.toHaveBeenCalled();
  });
});

/**
 * The control for the tooltips above (SCRUM-845): a student, who has no
 * handle, is still told to choose one, on the feed and on a thread.
 */
describe("a student with no handle", () => {
  beforeEach(() => {
    fns.me.mockResolvedValue(null);
  });

  it.each<{
    name: string;
    query: Record<string, string>;
    ui: () => ReactElement;
  }>([
    { name: "the feed", query: {}, ui: () => <FeedPage /> },
    { name: "a thread", query: { postId: "post-1" }, ui: () => <ThreadPage /> },
  ])(
    "is still told to choose a handle to vote and save on $name",
    async ({ query, ui }) => {
      mockRouter.query = query;
      renderPage(ui());

      const vote = await screen.findByRole("button", {
        name: "Upvote, 3 votes",
      });
      expect(vote).toBeDisabled();
      expect(vote).toHaveAccessibleDescription("Choose a handle to vote");
      expect(
        screen.getByRole("button", { name: "Save this post" }),
      ).toHaveAccessibleDescription("Choose a handle to save posts");
      expect(screen.queryByText(NOTICE)).toBeNull();
    },
  );
});

/**
 * The control for the thread case above: the same page, the same own post and
 * reply, and a member who is not suspended gets Edit on both. Without it, the
 * absences there would pass on a thread that never drew author actions.
 */
it("draws Edit on the member's own post and reply when they are not suspended", async () => {
  fns.me.mockResolvedValue(MEMBER);
  mockRouter.query = { postId: "post-1" };
  renderPage(<ThreadPage />);

  expect(await screen.findByText(OWN_REPLY.content)).toBeVisible();
  await waitFor(() =>
    expect(screen.getAllByRole("button", { name: "Edit" })).toHaveLength(2),
  );
});
