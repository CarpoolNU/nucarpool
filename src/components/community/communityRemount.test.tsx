import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState, type ReactElement } from "react";
import FeedPage from "../../pages/community/index";
import SearchPage from "../../pages/community/search";
import SavedPage from "../../pages/community/saved";
import ProfilePage from "../../pages/community/u/[handle]";
import ThreadPage from "../../pages/community/[postId]";
import CommunityModeration from "../Admin/CommunityModeration";
import type { PublicPost } from "../../server/community/content/public";
import type { PostPage } from "../../server/community/content/service";

/**
 * Every Community list is re-read when the reader comes back to it
 * (SCRUM-779).
 *
 * **The risk.** Each Community list is written to from a page that is not the
 * one showing it: a post is created in the composer, and deleted, edited, voted
 * on and saved from its thread. The feed, search, saved list, profile list,
 * thread and moderation queue are all unmounted at the time of the write, and
 * `utils/trpc.ts` turns `refetchOnMount` off globally. So returning to one
 * served the cache as it was when the reader left: a deleted post still
 * listed, a just-created one missing, the old title and the old vote.
 *
 * **Why this is a remount test and not an invalidation test.** The writes
 * already called `invalidate()`, and it was the defect. It defaults to
 * `refetchType: "active"`, so an unmounted query is only marked, and React
 * Query's `shouldFetchOn` reads `refetchOnMount` *before* staleness, so the
 * mark changes nothing when the page remounts. The behaviour that matters is
 * "a second mount re-asks", so that is what each case counts. A spy on
 * `invalidate` would have passed against the broken code.
 *
 * **The client is built from the app's own `defaultQueryOptions`**, taken
 * through `requireActual` past this file's own mock of the module. A
 * `QueryClient` with test-local defaults leaves `refetchOnMount` at React
 * Query's permissive default, and under that this suite would pass with the
 * opt-in removed. The control in each case proves the real policy is in force:
 * `profiles.me` is read on the same mount, takes the defaults, and must *not*
 * be re-read.
 *
 * **`communityQueryOptions` is imported by the pages from its own module, not
 * from `utils/trpc`,** so the mock below cannot swallow it. Had it been an
 * export of the mocked module, it would be `undefined` here, spreading it
 * would be a no-op, and every case would fail for a reason unrelated to the
 * pages.
 *
 * Counts are read off the `queryFn`, as `auditLogRemount.test.tsx` does, for
 * the reason `trpcHarness.ts` gives.
 */

const fns = {
  me: jest.fn(),
  categories: jest.fn(),
  list: jest.fn(),
  byId: jest.fn(),
  comments: jest.fn(),
  saved: jest.fn(),
  byHandle: jest.fn(),
  profilePosts: jest.fn(),
  queue: jest.fn(),
  deletePost: jest.fn(),
};

jest.mock("../../utils/trpc", () =>
  require("../../testing/trpcHarness").buildTrpcMock({
    "community.profiles.me": { query: () => fns.me() },
    "community.posts.categories": { query: () => fns.categories() },
    "community.posts.list": {
      infiniteQuery: () => fns.list(),
      // The real `utils.…reset()` is `resetQueries` on the procedure's key.
      reset: (queryClient: import("@tanstack/react-query").QueryClient) =>
        queryClient.resetQueries({ queryKey: ["community.posts.list"] }),
    },
    "community.posts.byId": { query: () => fns.byId() },
    "community.comments.list": { infiniteQuery: () => fns.comments() },
    "community.saved.list": { infiniteQuery: () => fns.saved() },
    "community.profiles.byHandle": { query: () => fns.byHandle() },
    "community.profiles.posts": { infiniteQuery: () => fns.profilePosts() },
    "community.moderation.queue": { infiniteQuery: () => fns.queue() },
    // Rendered by the rows and the thread, never called here. Literals rather
    // than a shared const: the spec object is read while the pages import,
    // before a const declared in this file has initialised.
    "community.posts.create": { inertMutation: true },
    "community.posts.edit": { inertMutation: true },
    "community.posts.delete": { mutation: () => fns.deletePost() },
    "community.comments.create": { inertMutation: true },
    "community.comments.edit": { inertMutation: true },
    "community.comments.delete": { inertMutation: true },
    "community.votes.vote": { inertMutation: true },
    "community.votes.unvote": { inertMutation: true },
    "community.saved.save": { inertMutation: true },
    "community.saved.unsave": { inertMutation: true },
    "community.reports.create": { inertMutation: true },
    "community.profiles.create": { inertMutation: true },
    "community.moderation.review": { inertMutation: true },
    "community.moderation.identify": { inertMutation: true },
    "community.moderation.suspend": { inertMutation: true },
    "community.moderation.unsuspend": { inertMutation: true },
  }),
);

/** The page's query string. Each case sets its own before rendering. */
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

// `CommunityShell` renders the app header, which reads the session and its own
// queries. None of that is what this suite is about.
jest.mock("../Header", () => ({ __esModule: true, default: () => null }));

// The pages' `getServerSideProps`, stubbed as `pageGuardCoverage.test.ts`
// stubs it: the real `authOptions` loads the NextAuth server config.
jest.mock("../../pages/api/auth/[...nextauth]", () => ({ authOptions: {} }));
jest.mock("next-auth", () => ({ getServerSession: jest.fn() }));

/** The real policy object, past this file's own mock of the module. */
const { defaultQueryOptions } = jest.requireActual("../../utils/trpc");

const MEMBER = { handle: "viewer", memberSince: "2026-10" };

const post = (overrides: Partial<PublicPost> = {}): PublicPost => ({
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
  ...overrides,
});

const postPage = (...posts: PublicPost[]): PostPage => ({
  posts,
  nextCursor: null,
});

const STALE_TITLE = "Rides to Kendall on Mondays";
const FRESH_TITLE = "Rides to Kendall on Mondays and Wednesdays";

const report = (contentSnapshot: string) => ({
  id: "report-1",
  targetType: "POST",
  targetId: "post-1",
  reason: "SPAM",
  message: null,
  contentSnapshot,
  status: "OPEN",
  reportedHandle: "QuietOtter",
  dateCreated: new Date("2026-11-20T15:00:00Z"),
  urgent: false,
  postId: "post-1",
  openReportCount: 1,
});

beforeEach(() => {
  for (const fn of Object.values(fns)) fn.mockReset();
  fns.me.mockResolvedValue(MEMBER);
  fns.categories.mockResolvedValue([]);
  fns.list.mockResolvedValue(postPage());
  // Titled apart from `STALE_TITLE`, so the replies case finds one match.
  fns.byId.mockResolvedValue(post({ title: "Thread opener" }));
  fns.comments.mockResolvedValue({ comments: [], nextCursor: null });
  fns.saved.mockResolvedValue(postPage());
  fns.byHandle.mockResolvedValue({ handle: "avery", memberSince: "2026-09" });
  fns.profilePosts.mockResolvedValue(postPage());
  fns.deletePost.mockResolvedValue({ postId: "post-2" });
  fns.queue.mockResolvedValue({
    reports: [],
    nextCursor: null,
    openUrgentCount: 0,
  });
});

/**
 * Mounts `ui`, lets it settle on `visible`, unmounts it, and mounts it again
 * on **the same client** - a fresh client would discard the cache and force a
 * load whatever `refetchOnMount` said, which is the reading this suite has to
 * rule out. Resolves once `fn` has been called a second time.
 *
 * Asserts the control on the way: `profiles.me`, when the page reads it, is
 * not re-read. A mount that re-read *everything* would mean the client's
 * policy was permissive and the opt-in was never what was being tested.
 */
const remount = async (
  ui: ReactElement,
  fn: jest.Mock,
  visible: string,
  { control = true } = {},
) => {
  const client = new QueryClient({
    defaultOptions: { queries: defaultQueryOptions },
  });
  const withClient = (
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>
  );

  const first = render(withClient);
  // Settle the first visit before counting anything, so the remount's fetch
  // cannot be confused with the initial one still in flight.
  expect(await screen.findByText(visible)).toBeVisible();
  await waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
  const meCallsBefore = fns.me.mock.calls.length;

  // Navigating to the page that writes unmounts this one. The cache outlives
  // it for the five minutes of the default `gcTime`.
  first.unmount();
  render(withClient);

  await waitFor(() => expect(fn).toHaveBeenCalledTimes(2));
  if (control) {
    expect(meCallsBefore).toBeGreaterThan(0);
    expect(fns.me).toHaveBeenCalledTimes(meCallsBefore);
  }
};

describe("the Community feed across a write made on another page", () => {
  it("lists a post created in the composer once the author comes back", async () => {
    const created = post({ id: "post-2", title: "Splitting a Zipcar" });
    fns.list
      .mockResolvedValueOnce(postPage(post()))
      .mockResolvedValue(postPage(created, post()));

    await remount(<FeedPage />, fns.list, STALE_TITLE);

    expect(await screen.findByText("Splitting a Zipcar")).toBeVisible();
  });

  it("no longer lists a post the author deleted from its thread", async () => {
    const deleted = post({ id: "post-2", title: "Splitting a Zipcar" });
    fns.list
      .mockResolvedValueOnce(postPage(deleted, post()))
      .mockResolvedValue(postPage(post()));

    await remount(<FeedPage />, fns.list, "Splitting a Zipcar");

    await waitFor(() =>
      expect(screen.queryByText("Splitting a Zipcar")).toBeNull(),
    );
    expect(screen.getByText(STALE_TITLE)).toBeVisible();
  });

  it("shows the vote the reader cast on the thread", async () => {
    fns.list
      .mockResolvedValueOnce(postPage(post()))
      .mockResolvedValue(
        postPage(post({ voteCount: 4, viewerHasVoted: true })),
      );

    await remount(<FeedPage />, fns.list, STALE_TITLE);

    // The voted state is `aria-pressed`, not the name (SCRUM-795).
    expect(
      await screen.findByRole("button", {
        name: "Upvote, 4 votes",
        pressed: true,
      }),
    ).toHaveTextContent("4");
  });
});

/**
 * The delete, end to end: feed, into the thread, Delete, and back.
 *
 * The remount cases above prove the feed *re-asks*. This proves what the
 * author *sees* while it does. Re-asking alone would still paint the cached
 * feed for one round trip, deleted post included - one click from "This post
 * isn't available", which is the defect as the audit found it. The thread
 * therefore resets the cached lists before it navigates, and the assertion
 * that matters is the one made while the feed's fetch is still in flight.
 */
describe("deleting a post from its thread", () => {
  /** Which page the stand-in router is on. Set by `router.replace`. */
  let goTo: (page: "feed" | "thread") => void = () => undefined;
  const App = () => {
    const [page, setPage] = useState<"feed" | "thread">("feed");
    goTo = setPage;
    return page === "feed" ? <FeedPage /> : <ThreadPage />;
  };

  it("lands on a feed that never shows the deleted post", async () => {
    const user = userEvent.setup();
    const doomed = post({ id: "post-2", title: "Splitting a Zipcar" });
    let serveFeed: (page: PostPage) => void = () => undefined;
    fns.list.mockResolvedValueOnce(postPage(doomed, post())).mockReturnValue(
      new Promise<PostPage>((resolve) => {
        serveFeed = resolve;
      }),
    );
    fns.byId.mockResolvedValue({ ...doomed, viewerIsAuthor: true });
    mockRouter.query = {};
    mockRouter.replace.mockImplementation(async () => {
      mockRouter.query = {};
      goTo("feed");
    });

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: defaultQueryOptions } })
        }
      >
        <App />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Splitting a Zipcar")).toBeVisible();

    mockRouter.query = { postId: "post-2" };
    act(() => goTo("thread"));
    expect(
      await screen.findByRole("heading", { name: "Splitting a Zipcar" }),
    ).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Yes, delete" }));

    await waitFor(() =>
      expect(mockRouter.replace).toHaveBeenCalledWith("/community"),
    );
    // Back on the feed with its fetch still in flight: the loading state, not
    // the cached rows.
    expect(await screen.findByText("Loading posts…")).toBeVisible();
    expect(screen.queryByText("Splitting a Zipcar")).toBeNull();
    expect(fns.list).toHaveBeenCalledTimes(2);

    await act(async () => serveFeed(postPage(post())));
    expect(await screen.findByText(STALE_TITLE)).toBeVisible();
    expect(screen.queryByText("Splitting a Zipcar")).toBeNull();
  });
});

/**
 * The title edit, on every opted-in query. A rename is the one change every
 * list renders, so it stands in for the rest: whatever made the title
 * refresh made the counts and the saved state refresh with it.
 */
describe.each([
  {
    name: "search results",
    query: { q: "Kendall" },
    ui: () => <SearchPage />,
    fn: () => fns.list,
    respond: (title: string) => postPage(post({ title })),
  },
  {
    name: "the saved list",
    query: {},
    ui: () => <SavedPage />,
    fn: () => fns.saved,
    respond: (title: string) => postPage(post({ title, viewerHasSaved: true })),
  },
  {
    name: "a profile's posts",
    query: { handle: "avery" },
    ui: () => <ProfilePage />,
    fn: () => fns.profilePosts,
    respond: (title: string) => postPage(post({ title })),
  },
  {
    name: "the thread's post",
    query: { postId: "post-1" },
    ui: () => <ThreadPage />,
    fn: () => fns.byId,
    respond: (title: string) => post({ title }),
  },
  {
    name: "the thread's replies",
    query: { postId: "post-1" },
    ui: () => <ThreadPage />,
    fn: () => fns.comments,
    // A reply rather than a title: the replies are their own query.
    respond: (content: string) => ({
      comments: [
        {
          id: "comment-1",
          content,
          author: { handle: "blake" },
          dateCreated: new Date("2026-11-30T16:00:00Z"),
          edited: false,
          viewerIsAuthor: false,
        },
      ],
      nextCursor: null,
    }),
  },
])(
  "$name across a write made on another page",
  ({ query, ui, fn, respond }) => {
    it("is re-read on the second visit", async () => {
      mockRouter.query = query as Record<string, string>;
      fn()
        .mockResolvedValueOnce(respond(STALE_TITLE))
        .mockResolvedValue(respond(FRESH_TITLE));

      await remount(ui(), fn(), STALE_TITLE);

      expect(await screen.findByText(FRESH_TITLE)).toBeVisible();
      expect(screen.queryByText(STALE_TITLE)).toBeNull();
    });
  },
);

describe("the moderation queue across a report filed on another page", () => {
  /*
   * No control here: the console reads nothing else on mount. The client is
   * the one `remount` builds for every case above, whose controls are what
   * prove its policy is the app's.
   */
  it("is re-read on the second visit", async () => {
    fns.queue
      .mockResolvedValueOnce({
        reports: [report("The first report")],
        nextCursor: null,
        openUrgentCount: 0,
      })
      .mockResolvedValue({
        reports: [report("A report filed since")],
        nextCursor: null,
        openUrgentCount: 0,
      });

    await remount(<CommunityModeration />, fns.queue, "The first report", {
      control: false,
    });

    expect(await screen.findByText("A report filed since")).toBeVisible();
  });
});
