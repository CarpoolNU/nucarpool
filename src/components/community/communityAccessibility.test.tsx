import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import FeedPage from "../../pages/community/index";
import NewPostPage from "../../pages/community/new";
import SavedPage from "../../pages/community/saved";
import SearchPage from "../../pages/community/search";
import ProfilePage from "../../pages/community/u/[handle]";
import ThreadPage from "../../pages/community/[postId]";
import type {
  PublicComment,
  PublicPost,
} from "../../server/community/content/public";

/**
 * Keyboard and screen-reader behaviour of the Community pages (SCRUM-795).
 *
 * **jsdom does not blur a disabled element**, which decides how the focus
 * cases are written. A browser moves focus from a control to `<body>` the
 * moment it is disabled; jsdom leaves it where it was. So `toHaveFocus()` on
 * its own passes against the very code this ticket fixed, and each pending
 * case asserts the mechanism as well: the pressed control still has focus,
 * *and is not `disabled`*, and says it is unavailable through `aria-disabled`.
 * The guard that replaced `disabled` is pinned by counting the requests a
 * second press sends.
 *
 * The pages are rendered whole, through the shared harness, as
 * `composers.test.tsx` does — so what is tested is the wiring each page
 * actually has, not a component in isolation that the page might not use.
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
  save: jest.fn(),
  createPost: jest.fn(),
  createComment: jest.fn(),
};

jest.mock("../../utils/trpc", () =>
  require("../../testing/trpcHarness").buildTrpcMock({
    "community.profiles.me": { query: () => fns.me() },
    "community.posts.categories": { query: () => fns.categories() },
    "community.posts.list": { infiniteQuery: () => fns.list() },
    "community.posts.byId": { query: () => fns.byId() },
    "community.comments.list": { infiniteQuery: () => fns.comments() },
    "community.saved.list": { infiniteQuery: () => fns.saved() },
    "community.profiles.byHandle": { query: () => fns.byHandle() },
    "community.profiles.posts": { infiniteQuery: () => fns.profilePosts() },
    "community.votes.vote": {
      mutation: (variables: unknown) => fns.vote(variables),
    },
    "community.saved.save": {
      mutation: (variables: unknown) => fns.save(variables),
    },
    "community.posts.create": {
      mutation: (variables: unknown) => fns.createPost(variables),
    },
    "community.comments.create": {
      mutation: (variables: unknown) => fns.createComment(variables),
    },
    // Real mutations, not inert ones: a press calls `reset()` on both halves of
    // the pair, and the inert stub has no `reset`.
    "community.votes.unvote": { mutation: () => undefined },
    "community.saved.unsave": { mutation: () => undefined },
    "community.posts.edit": { inertMutation: true },
    "community.posts.delete": { inertMutation: true },
    "community.comments.edit": { inertMutation: true },
    "community.comments.delete": { inertMutation: true },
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

// As in `composers.test.tsx`. The app header is mocked away, which also keeps
// the account menu's own `h1` out of the heading counts below; that one is
// rendered only while the menu is open.
jest.mock("../Header", () => ({ __esModule: true, default: () => null }));
jest.mock("../../pages/api/auth/[...nextauth]", () => ({ authOptions: {} }));
jest.mock("next-auth", () => ({ getServerSession: jest.fn() }));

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

const comment = (overrides: Partial<PublicComment> = {}): PublicComment => ({
  id: "comment-1",
  content: "Count me in.",
  author: { handle: "viewer" },
  dateCreated: new Date("2026-11-30T16:00:00Z"),
  edited: false,
  viewerIsAuthor: true,
  ...overrides,
});

const postPage = (...posts: PublicPost[]) => ({ posts, nextCursor: null });

/** A promise the test settles, so a mutation can be held in flight. */
const held = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
};

beforeEach(() => {
  for (const fn of Object.values(fns)) fn.mockReset();
  mockRouter.query = {};
  fns.me.mockResolvedValue(MEMBER);
  fns.categories.mockResolvedValue([
    { slug: "rides", name: "Rides", description: "Offering or asking." },
  ]);
  fns.list.mockResolvedValue(postPage(post()));
  fns.byId.mockResolvedValue(post());
  fns.comments.mockResolvedValue({ comments: [], nextCursor: null });
  fns.saved.mockResolvedValue(postPage(post({ viewerHasSaved: true })));
  fns.byHandle.mockResolvedValue({ handle: "avery", memberSince: "2026-09" });
  fns.profilePosts.mockResolvedValue(postPage(post()));
});

const renderPage = (ui: ReactElement) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: {
            queries: { retry: false },
            mutations: { retry: false },
          },
        })
      }
    >
      {ui}
    </QueryClientProvider>,
  );

const openThread = async (overrides: Partial<PublicPost> = {}) => {
  fns.byId.mockResolvedValue(post(overrides));
  mockRouter.query = { postId: "post-1" };
  renderPage(<ThreadPage />);
  await screen.findByRole("heading", { level: 1 });
};

/** Presses the focused element the way a keyboard reader does. */
const pressEnterOn = async (element: HTMLElement) => {
  const user = userEvent.setup();
  element.focus();
  await user.keyboard("{Enter}");
  return user;
};

/** The three facts that together mean "focus survives the wait". */
const expectHeldWithFocus = (button: HTMLElement) => {
  expect(button).toHaveFocus();
  expect(button).not.toBeDisabled();
  expect(button).toHaveAttribute("aria-disabled", "true");
};

describe("the vote button", () => {
  it("is named by its count, singular at one", async () => {
    await openThread({ voteCount: 1 });

    expect(
      screen.getByRole("button", { name: "Upvote, 1 vote" }),
    ).toBeVisible();
  });

  it("announces the count and that it is not pressed", async () => {
    await openThread({ voteCount: 3 });

    const vote = screen.getByRole("button", { name: "Upvote, 3 votes" });
    expect(vote).toHaveAttribute("aria-pressed", "false");
  });

  it("announces the count and that it is pressed, under the same name", async () => {
    // The name does not flip to "Remove your upvote": the voted state is the
    // pressed state, and saying it twice reads as two different controls.
    await openThread({ voteCount: 4, viewerHasVoted: true });

    const vote = screen.getByRole("button", { name: "Upvote, 4 votes" });
    expect(vote).toHaveAttribute("aria-pressed", "true");
  });

  it("keeps keyboard focus through a vote, and refuses a second press while it is pending", async () => {
    const request = held<{ postId: string }>();
    fns.vote.mockReturnValue(request.promise);
    await openThread();

    const vote = screen.getByRole("button", { name: "Upvote, 3 votes" });
    const user = await pressEnterOn(vote);

    await waitFor(() => expectHeldWithFocus(vote));
    await user.keyboard("{Enter}");
    expect(fns.vote).toHaveBeenCalledTimes(1);

    await act(async () => request.resolve({ postId: "post-1" }));
    await waitFor(() => expect(vote).toHaveAttribute("aria-disabled", "false"));
    expect(vote).toHaveFocus();
  });
});

describe("the save button", () => {
  it("keeps keyboard focus through a save, and refuses a second press while it is pending", async () => {
    const request = held<{ postId: string }>();
    fns.save.mockReturnValue(request.promise);
    await openThread();

    const save = screen.getByRole("button", { name: "Save this post" });
    const user = await pressEnterOn(save);

    await waitFor(() => expectHeldWithFocus(save));
    await user.keyboard("{Enter}");
    expect(fns.save).toHaveBeenCalledTimes(1);

    await act(async () => request.resolve({ postId: "post-1" }));
  });
});

describe("the submit buttons", () => {
  it("keeps focus on Post reply while it sends, then hands it to the emptied reply box", async () => {
    const request = held<{ id: string }>();
    fns.createComment.mockReturnValue(request.promise);
    await openThread();

    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Add a reply"), "Count me in.");
    const postReply = screen.getByRole("button", { name: "Post reply" });
    await pressEnterOn(postReply);

    const sending = screen.getByRole("button", { name: "Posting…" });
    await waitFor(() => expectHeldWithFocus(sending));
    await user.keyboard("{Enter}");
    expect(fns.createComment).toHaveBeenCalledTimes(1);

    // The empty draft disables the button, so focus cannot stay on it.
    await act(async () => request.resolve({ id: "comment-2" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Add a reply")).toHaveFocus(),
    );
    expect(screen.getByLabelText("Add a reply")).toHaveValue("");
  });

  it("keeps focus on Post while the new post sends", async () => {
    const request = held<{ id: string }>();
    fns.createPost.mockReturnValue(request.promise);
    renderPage(<NewPostPage />);
    await waitFor(() =>
      expect(screen.getByLabelText("Category")).toHaveValue("rides"),
    );

    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Title"), "Splitting a Zipcar");
    await user.type(
      screen.getByLabelText("Body"),
      "Anyone heading to Waltham?",
    );
    await pressEnterOn(screen.getByRole("button", { name: "Post" }));

    const sending = screen.getByRole("button", { name: "Posting…" });
    await waitFor(() => expectHeldWithFocus(sending));
    await user.keyboard("{Enter}");
    expect(fns.createPost).toHaveBeenCalledTimes(1);

    await act(async () => request.resolve({ id: "post-2" }));
  });
});

describe("the author's controls", () => {
  it("moves focus into the title field on Edit, and back to Edit on Cancel", async () => {
    await openThread({ viewerIsAuthor: true });
    const user = await pressEnterOn(
      screen.getByRole("button", { name: "Edit" }),
    );

    expect(screen.getByLabelText("Title")).toHaveFocus();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Edit" })).toHaveFocus();
  });

  it("moves focus into a reply's editor on Edit", async () => {
    fns.comments.mockResolvedValue({
      comments: [comment()],
      nextCursor: null,
    });
    await openThread();
    const reply = (await screen.findByText("Count me in.")).closest("li");
    if (!reply) throw new Error("the reply row did not render");

    await pressEnterOn(within(reply).getByRole("button", { name: "Edit" }));

    expect(screen.getByLabelText("Edit your reply")).toHaveFocus();
  });

  it('lands the delete confirm on "Keep it", so a second press does not delete', async () => {
    await openThread({ viewerIsAuthor: true });
    const user = await pressEnterOn(
      screen.getByRole("button", { name: "Delete" }),
    );

    expect(screen.getByRole("button", { name: "Keep it" })).toHaveFocus();
    expect(
      screen.getByRole("button", { name: "Yes, delete" }),
    ).not.toHaveFocus();

    // The same key again is the one that used to delete.
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Delete" })).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Yes, delete" })).toBeNull();
  });
});

describe("page headings", () => {
  const expectOneH1 = (name?: string) => {
    const headings = screen.getAllByRole("heading", { level: 1 });
    expect(headings).toHaveLength(1);
    if (name) expect(headings[0]).toHaveTextContent(name);
  };

  it("gives the feed exactly one h1", async () => {
    renderPage(<FeedPage />);
    await screen.findByText("Rides to Kendall on Mondays");

    expectOneH1("Community");
  });

  it("gives a post exactly one h1, its title", async () => {
    await openThread();

    expectOneH1("Rides to Kendall on Mondays");
  });

  it("keeps the post's h1 while the post is being edited", async () => {
    await openThread({ viewerIsAuthor: true });
    await pressEnterOn(screen.getByRole("button", { name: "Edit" }));

    expectOneH1("Rides to Kendall on Mondays");
  });

  it("gives the composer exactly one h1", async () => {
    renderPage(<NewPostPage />);
    await screen.findByLabelText("Title");

    expectOneH1("Write a post");
  });

  it("gives the saved list exactly one h1", async () => {
    renderPage(<SavedPage />);
    await screen.findByText("Rides to Kendall on Mondays");

    expectOneH1("Saved");
  });

  it("gives search exactly one h1", async () => {
    mockRouter.query = { q: "kendall" };
    renderPage(<SearchPage />);
    await screen.findByText("Rides to Kendall on Mondays");

    expectOneH1("kendall");
  });

  it("gives a profile exactly one h1", async () => {
    mockRouter.query = { handle: "avery" };
    renderPage(<ProfilePage />);
    await screen.findByText("Rides to Kendall on Mondays");

    expectOneH1("avery");
  });
});
