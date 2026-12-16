import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import FeedPage from "../../pages/community/index";
import SearchPage from "../../pages/community/search";
import SavedPage from "../../pages/community/saved";
import ProfilePage from "../../pages/community/u/[handle]";
import ThreadPage from "../../pages/community/[postId]";
import type {
  PublicComment,
  PublicPost,
} from "../../server/community/content/public";
import type { PostPage } from "../../server/community/content/service";

/**
 * Every write made on a Community page re-reads what that page is showing
 * (SCRUM-858).
 *
 * **Why this suite exists.** Under the classic hooks the harness turned
 * `utils.x.invalidate()` into a spy that recorded and did nothing, and no
 * suite asserted on it, so a deleted invalidation failed nothing. Moving the
 * pages to `useTRPC()` makes invalidation real, and adds a way for it to break
 * that the classic call did not have: `queryFilter` and `infiniteQueryFilter`
 * each put a `type` in the key, so a filter of the wrong type matches nothing
 * and refetches nothing, silently. So each case here makes the write and
 * waits for the re-read to reach the screen, and deleting any one of these
 * invalidations, or giving it the wrong filter type, fails a case.
 *
 * **Not covered, because nothing could observe it:** the composer's
 * `posts.list` invalidation, and the saved and profile pages' `onClaimed`
 * ones. The composer's lands on a feed that is unmounted and re-reads on mount
 * anyway (`communityQueryOptions`, SCRUM-779). The `onClaimed` ones land on
 * queries that are disabled until membership arrives, and enabling them
 * fetches them regardless.
 *
 * The client is built from the app's own `defaultQueryOptions`, as
 * `communityRemount.test.tsx` builds it, so `refetchOnMount: false` is in
 * force and a re-read cannot come from a remount.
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
  vote: jest.fn(),
  unsave: jest.fn(),
  createComment: jest.fn(),
  editComment: jest.fn(),
};

jest.mock("../../utils/trpc", () =>
  require("../../testing/trpcHarness").buildTrpcMock({
    "community.profiles.me": { query: () => fns.me() },
    "community.posts.categories": { query: () => fns.categories() },
    "community.posts.list": { infiniteQuery: () => fns.list() },
    "community.posts.byId": { query: () => fns.byId() },
    "community.comments.list": {
      infiniteQuery: (_input: unknown, context: { pageParam?: unknown }) =>
        fns.comments(context.pageParam),
    },
    "community.saved.list": { infiniteQuery: () => fns.saved() },
    "community.profiles.byHandle": { query: () => fns.byHandle() },
    "community.profiles.posts": { infiniteQuery: () => fns.profilePosts() },
    "community.votes.vote": {
      mutation: (variables: unknown) => fns.vote(variables),
    },
    "community.saved.unsave": {
      mutation: (variables: unknown) => fns.unsave(variables),
    },
    "community.comments.create": {
      mutation: (variables: unknown) => fns.createComment(variables),
    },
    "community.comments.edit": {
      mutation: (variables: unknown) => fns.editComment(variables),
    },
    // Rendered by the rows and the thread, never pressed here. Literals
    // rather than a shared const: the spec object is read while the pages
    // import, before a const declared in this file has initialised.
    "community.votes.unvote": { inertMutation: true },
    "community.saved.save": { inertMutation: true },
    "community.posts.edit": { inertMutation: true },
    "community.posts.delete": { inertMutation: true },
    "community.comments.delete": { inertMutation: true },
    "community.reports.create": { inertMutation: true },
    "community.profiles.create": { inertMutation: true },
    "community.profiles.handleChoices": { inertQuery: true },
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

const comment = (overrides: Partial<PublicComment> = {}): PublicComment => ({
  id: "comment-1",
  content: "I can drive on Mondays.",
  author: { handle: "blake" },
  viewerIsAuthor: false,
  dateCreated: new Date("2026-11-30T16:00:00Z"),
  edited: false,
  ...overrides,
});

beforeEach(() => {
  for (const fn of Object.values(fns)) fn.mockReset();
  mockRouter.query = {};
  fns.me.mockResolvedValue(MEMBER);
  fns.categories.mockResolvedValue([]);
  fns.list.mockResolvedValue(postPage());
  fns.byId.mockResolvedValue(post());
  fns.comments.mockResolvedValue({ comments: [], nextCursor: null });
  fns.saved.mockResolvedValue(postPage());
  fns.byHandle.mockResolvedValue({ handle: "avery", memberSince: "2026-09" });
  fns.profilePosts.mockResolvedValue(postPage());
  fns.vote.mockResolvedValue({ voted: true });
  fns.unsave.mockResolvedValue({ saved: false });
  fns.createComment.mockResolvedValue({ id: "comment-2" });
  fns.editComment.mockResolvedValue({ id: "comment-1" });
});

const renderPage = (ui: ReactElement) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: defaultQueryOptions } })
      }
    >
      {ui}
    </QueryClientProvider>,
  );

/** The upvote control, by the count its name carries (SCRUM-795). */
const upvote = (votes: number) =>
  screen.findByRole("button", { name: `Upvote, ${votes} votes` });

describe("a vote on a list page", () => {
  /**
   * The row's count comes from the list, so the list is what has to be
   * re-read. The first answer is the count before the vote and every later
   * one is the count after it.
   */
  it.each([
    ["the feed", () => <FeedPage />, {}, () => fns.list],
    ["a search", () => <SearchPage />, { q: "kendall" }, () => fns.list],
    [
      "a profile",
      () => <ProfilePage />,
      { handle: "avery" },
      () => fns.profilePosts,
    ],
  ])(
    "re-reads %s, so the new count reaches the row",
    async (_name, page, query, list) => {
      const user = userEvent.setup();
      list()
        .mockResolvedValueOnce(postPage(post()))
        .mockResolvedValue(
          postPage(post({ voteCount: 4, viewerHasVoted: true })),
        );
      mockRouter.query = query;

      renderPage(page());
      await user.click(await upvote(3));

      expect(await upvote(4)).toBeVisible();
      expect(fns.vote).toHaveBeenCalledWith({ postId: "post-1" });
      expect(list()).toHaveBeenCalledTimes(2);
    },
  );
});

describe("removing a post from the saved list", () => {
  it("re-reads the list, so the row goes", async () => {
    const user = userEvent.setup();
    const title = "Splitting a Zipcar";
    fns.saved
      .mockResolvedValueOnce(
        postPage(post({ title, viewerHasSaved: true }), post()),
      )
      .mockResolvedValue(postPage(post()));

    renderPage(<SavedPage />);
    expect(await screen.findByText(title)).toBeVisible();
    // The second row, still saved, is the one that stays.
    await user.click(
      screen.getAllByRole("button", { name: "Remove from saved" })[0]!,
    );

    await waitFor(() => expect(screen.queryByText(title)).toBeNull());
    expect(fns.unsave).toHaveBeenCalledWith({ postId: "post-1" });
    expect(fns.saved).toHaveBeenCalledTimes(2);
  });
});

describe("the thread", () => {
  beforeEach(() => {
    mockRouter.query = { postId: "post-1" };
  });

  it("re-reads the post after a vote on it, so the new count shows", async () => {
    const user = userEvent.setup();
    fns.byId
      .mockResolvedValueOnce(post())
      .mockResolvedValue(post({ voteCount: 4, viewerHasVoted: true }));

    renderPage(<ThreadPage />);
    await user.click(await upvote(3));

    expect(await upvote(4)).toBeVisible();
    expect(fns.byId).toHaveBeenCalledTimes(2);
  });

  it("re-reads the replies after one is posted, so it shows", async () => {
    const user = userEvent.setup();
    const reply = "Count me in for Mondays.";
    fns.comments
      .mockResolvedValueOnce({ comments: [], nextCursor: null })
      .mockResolvedValue({
        comments: [comment({ id: "comment-2", content: reply })],
        nextCursor: null,
      });

    renderPage(<ThreadPage />);
    expect(
      await screen.findByText("No replies yet. Be the first."),
    ).toBeVisible();
    await user.type(screen.getByLabelText("Add a reply"), reply);
    await user.click(screen.getByRole("button", { name: "Post reply" }));

    expect(await screen.findByText(reply)).toBeVisible();
    expect(fns.createComment).toHaveBeenCalledWith({
      postId: "post-1",
      content: reply,
    });
  });

  /**
   * SCRUM-691: a reply that lands past the first page is on no page the
   * reader holds, so the thread drains forward to it. Whether to drain is read
   * back out of the cache after the re-read, under the exact key the thread's
   * own query uses — a key of the wrong type finds nothing, reads as "no more
   * pages", and the reply never appears.
   */
  it("drains forward to a reply that lands past the first page", async () => {
    const user = userEvent.setup();
    const reply = "Count me in for Mondays.";
    fns.comments.mockImplementation(async (cursor: unknown) =>
      cursor === undefined || cursor === null
        ? { comments: [comment()], nextCursor: "comment-1" }
        : {
            comments: [comment({ id: "comment-2", content: reply })],
            nextCursor: null,
          },
    );

    renderPage(<ThreadPage />);
    expect(await screen.findByText("I can drive on Mondays.")).toBeVisible();
    await user.type(screen.getByLabelText("Add a reply"), reply);
    await user.click(screen.getByRole("button", { name: "Post reply" }));

    expect(await screen.findByText(reply)).toBeVisible();
    expect(fns.comments).toHaveBeenCalledWith("comment-1");
  });

  it("re-reads the replies after one is edited, so the new text shows", async () => {
    const user = userEvent.setup();
    const edited = "I can drive on Mondays and Fridays.";
    fns.comments
      .mockResolvedValueOnce({
        comments: [comment({ viewerIsAuthor: true })],
        nextCursor: null,
      })
      .mockResolvedValue({
        comments: [
          comment({ viewerIsAuthor: true, content: edited, edited: true }),
        ],
        nextCursor: null,
      });

    renderPage(<ThreadPage />);
    expect(await screen.findByText("I can drive on Mondays.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Edit" }));
    const field = screen.getByLabelText("Edit your reply");
    await user.clear(field);
    await user.type(field, edited);
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText(edited)).toBeVisible();
    expect(fns.editComment).toHaveBeenCalledWith({
      commentId: "comment-1",
      content: edited,
    });
  });
});
