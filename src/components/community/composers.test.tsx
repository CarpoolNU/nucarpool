import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import NewPostPage from "../../pages/community/new";
import ThreadPage from "../../pages/community/[postId]";
import {
  COMMENT_CONTENT_MAX_LENGTH,
  POST_CONTENT_MAX_LENGTH,
  POST_TITLE_MAX_LENGTH,
} from "../../server/community/content/domain/textLimits";
import type { PublicPost } from "../../server/community/content/public";

/**
 * The post and reply composers, against the three ways SCRUM-783 found them
 * failing a student:
 *
 *  1. **Over a length limit.** The counter went red at "-1 characters left"
 *     and the button stayed live, so the only way to learn the draft was
 *     refused was to send it — and the router's refusal is a Zod issue list.
 *  2. **No categories.** Unprovisioned or failed, the select was empty, Post
 *     stayed live, and `categorySlug: ""` failed the router's `min(1)`.
 *  3. **A validator refusal, however reached.** It was rendered verbatim, so a
 *     JSON array went on screen.
 *
 * The pages are rendered whole, through the shared harness, so the gate under
 * test is the one the page actually wires to its button — not a helper the
 * page might have stopped calling.
 */

const fns = {
  me: jest.fn(),
  categories: jest.fn(),
  byId: jest.fn(),
  comments: jest.fn(),
  createPost: jest.fn(),
  createComment: jest.fn(),
};

jest.mock("../../utils/trpc", () =>
  require("../../testing/trpcHarness").buildTrpcMock({
    "community.profiles.me": { query: () => fns.me() },
    "community.posts.categories": { query: () => fns.categories() },
    "community.posts.list": {},
    "community.posts.byId": { query: () => fns.byId() },
    "community.comments.list": { infiniteQuery: () => fns.comments() },
    "community.posts.create": {
      mutation: (variables: unknown) => fns.createPost(variables),
    },
    "community.comments.create": {
      mutation: (variables: unknown) => fns.createComment(variables),
    },
    // Wired by the thread's rows and controls, never fired here.
    "community.posts.edit": { inertMutation: true },
    "community.posts.delete": { inertMutation: true },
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

// As in `communityRemount.test.tsx`: the header reads the session and its own
// queries, and the pages' `getServerSideProps` loads the NextAuth config.
jest.mock("../Header", () => ({ __esModule: true, default: () => null }));
jest.mock("../../pages/api/auth/[...nextauth]", () => ({ authOptions: {} }));
jest.mock("next-auth", () => ({ getServerSession: jest.fn() }));

const MEMBER = { handle: "viewer", memberSince: "2026-10" };

const CATEGORIES = [
  { slug: "rides", name: "Rides", description: "Offering or asking." },
];

const POST: PublicPost = {
  id: "post-1",
  title: "Rides to Kendall on Mondays",
  content: "Leaving Huntington at 8.",
  categorySlug: "rides",
  categoryName: "Rides",
  author: { handle: "avery" },
  voteCount: 0,
  commentCount: 0,
  viewerHasVoted: false,
  viewerHasSaved: false,
  viewerIsAuthor: false,
  dateCreated: new Date("2026-11-30T15:00:00Z"),
  edited: false,
};

/**
 * What tRPC puts in `message` when an input fails the router's schema — here
 * the exact refusal reproduced live on 2026-12-02. Pretty-printed, as sent.
 */
const ZOD_DUMP = JSON.stringify(
  [
    {
      origin: "string",
      code: "too_small",
      minimum: 1,
      inclusive: true,
      path: ["categorySlug"],
      message: "Too small: expected string to have >=1 characters",
    },
  ],
  null,
  2,
);

const SUBMISSION_SENTENCE =
  "That couldn't be sent as written. Check what you entered and try again.";

beforeEach(() => {
  // The post composer keeps its draft here (SCRUM-811), and jsdom keeps one
  // `sessionStorage` for the whole file: without this, one case's typing
  // would open the next case's composer.
  window.sessionStorage.clear();
  for (const fn of Object.values(fns)) fn.mockReset();
  mockRouter.query = {};
  fns.me.mockResolvedValue(MEMBER);
  fns.categories.mockResolvedValue(CATEGORIES);
  fns.byId.mockResolvedValue(POST);
  fns.comments.mockResolvedValue({ comments: [], nextCursor: null });
  fns.createPost.mockResolvedValue({ id: "post-2" });
  fns.createComment.mockResolvedValue({ id: "comment-1" });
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

const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

/** No error on screen may open with JSON's first character. */
const expectNoSerializedError = () => {
  for (const alert of screen.queryAllByRole("alert")) {
    expect(alert.textContent?.trimStart()).not.toMatch(/^[[{]/);
  }
};

describe("the post composer", () => {
  const openComposer = async () => {
    renderPage(<NewPostPage />);
    // The category default lands after the categories query resolves.
    await waitFor(() =>
      expect(screen.getByLabelText("Category")).toHaveValue("rides"),
    );
  };

  const post = () => screen.getByRole("button", { name: "Post" });

  it("is postable with a category, a title and a body that fit", async () => {
    await openComposer();
    type("Title", "Splitting a Zipcar");
    type("Body", "Anyone heading to Waltham?");

    expect(post()).toBeEnabled();
  });

  it("will not post a title one character over its limit", async () => {
    await openComposer();
    type("Title", "x".repeat(POST_TITLE_MAX_LENGTH + 1));
    type("Body", "Anyone heading to Waltham?");

    expect(screen.getByText("-1 characters left")).toBeVisible();
    expect(post()).toBeDisabled();
  });

  it("will not post a body one character over its limit", async () => {
    await openComposer();
    type("Title", "Splitting a Zipcar");
    type("Body", "x".repeat(POST_CONTENT_MAX_LENGTH + 1));

    expect(post()).toBeDisabled();
  });

  it("counts padding the way the router does, before any trim", async () => {
    // `z.string().max(150)` sees the spaces; the service's trim comes after.
    await openComposer();
    type("Title", `${"x".repeat(POST_TITLE_MAX_LENGTH)} `);
    type("Body", "Anyone heading to Waltham?");

    expect(post()).toBeDisabled();
  });

  it("says posting is unavailable, and will not post, when there are no categories", async () => {
    fns.categories.mockResolvedValue([]);
    renderPage(<NewPostPage />);

    expect(
      await screen.findByText("Posting isn't available right now."),
    ).toBeVisible();
    type("Title", "Splitting a Zipcar");
    type("Body", "Anyone heading to Waltham?");
    expect(post()).toBeDisabled();
  });

  it("says posting is unavailable when the categories fail to load", async () => {
    fns.categories.mockRejectedValue(new Error("Something went wrong."));
    renderPage(<NewPostPage />);

    expect(
      await screen.findByText("Posting isn't available right now."),
    ).toBeVisible();
    type("Title", "Splitting a Zipcar");
    type("Body", "Anyone heading to Waltham?");
    expect(post()).toBeDisabled();
  });

  it("shows a sentence, not the issue list, when the router refuses the input", async () => {
    fns.createPost.mockRejectedValue(new Error(ZOD_DUMP));
    await openComposer();
    type("Title", "Splitting a Zipcar");
    type("Body", "Anyone heading to Waltham?");
    fireEvent.click(post());

    expect(await screen.findByText(SUBMISSION_SENTENCE)).toBeVisible();
    expectNoSerializedError();
  });

  it("still shows a refusal the service wrote as a sentence", async () => {
    fns.createPost.mockRejectedValue(
      new Error("You're posting faster than the limit allows."),
    );
    await openComposer();
    type("Title", "Splitting a Zipcar");
    type("Body", "Anyone heading to Waltham?");
    fireEvent.click(post());

    expect(
      await screen.findByText("You're posting faster than the limit allows."),
    ).toBeVisible();
  });
});

/**
 * SCRUM-811: the draft was plain `useState`, so a reload, the nav, Cancel or
 * Back lost it, while the page's own header comment said it survived a
 * reload. Unmounting and rendering the page afresh is every one of those exits
 * as the composer sees them: the component is gone and comes back new.
 */
describe("the post composer's draft", () => {
  const openComposer = async () => {
    const view = renderPage(<NewPostPage />);
    await waitFor(() =>
      expect(screen.getByLabelText("Category")).toHaveValue("rides"),
    );
    return view;
  };

  const TWO_CATEGORIES = [
    ...CATEGORIES,
    { slug: "parking", name: "Parking", description: "Where to leave it." },
  ];

  it("is still there after leaving the composer and coming back", async () => {
    fns.categories.mockResolvedValue(TWO_CATEGORIES);
    const first = await openComposer();
    fireEvent.change(screen.getByLabelText("Category"), {
      target: { value: "parking" },
    });
    type("Title", "Splitting a Zipcar");
    type("Body", "Anyone heading to Waltham?");
    first.unmount();

    renderPage(<NewPostPage />);

    expect(await screen.findByLabelText("Title")).toHaveValue(
      "Splitting a Zipcar",
    );
    expect(screen.getByLabelText("Body")).toHaveValue(
      "Anyone heading to Waltham?",
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Category")).toHaveValue("parking"),
    );
    expect(screen.getByRole("button", { name: "Post" })).toBeEnabled();
  });

  it("is gone once the post has been created", async () => {
    const first = await openComposer();
    type("Title", "Splitting a Zipcar");
    type("Body", "Anyone heading to Waltham?");
    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    await waitFor(() =>
      expect(mockRouter.push).toHaveBeenCalledWith("/community/post-2"),
    );
    first.unmount();

    await openComposer();

    expect(screen.getByLabelText("Title")).toHaveValue("");
    expect(screen.getByLabelText("Body")).toHaveValue("");
  });

  it("is kept when posting fails, so the student can try again", async () => {
    fns.createPost.mockRejectedValue(
      new Error("You're posting faster than the limit allows."),
    );
    const first = await openComposer();
    type("Title", "Splitting a Zipcar");
    type("Body", "Anyone heading to Waltham?");
    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    await screen.findByText("You're posting faster than the limit allows.");
    first.unmount();

    renderPage(<NewPostPage />);

    expect(await screen.findByLabelText("Body")).toHaveValue(
      "Anyone heading to Waltham?",
    );
  });

  it("is discarded by emptying the title and the body", async () => {
    const first = await openComposer();
    type("Title", "Splitting a Zipcar");
    type("Body", "Anyone heading to Waltham?");
    type("Title", "");
    type("Body", "");
    first.unmount();

    expect(window.sessionStorage.length).toBe(0);
  });

  it("is not shown to someone else signed in on the same tab", async () => {
    const first = await openComposer();
    type("Title", "Splitting a Zipcar");
    type("Body", "Anyone heading to Waltham?");
    first.unmount();

    fns.me.mockResolvedValue({ ...MEMBER, handle: "someone-else" });
    await openComposer();

    expect(screen.getByLabelText("Title")).toHaveValue("");
    expect(screen.getByLabelText("Body")).toHaveValue("");
  });

  it("falls back to the first category when the saved one has gone", async () => {
    fns.categories.mockResolvedValue(TWO_CATEGORIES);
    const first = await openComposer();
    fireEvent.change(screen.getByLabelText("Category"), {
      target: { value: "parking" },
    });
    type("Title", "Splitting a Zipcar");
    type("Body", "Anyone heading to Waltham?");
    first.unmount();

    fns.categories.mockResolvedValue(CATEGORIES);
    await openComposer();

    expect(screen.getByLabelText("Title")).toHaveValue("Splitting a Zipcar");
    expect(screen.getByRole("button", { name: "Post" })).toBeEnabled();
  });

  it("does not make Post live when there are no categories to post to", async () => {
    const first = await openComposer();
    type("Title", "Splitting a Zipcar");
    type("Body", "Anyone heading to Waltham?");
    first.unmount();

    fns.categories.mockResolvedValue([]);
    renderPage(<NewPostPage />);

    expect(
      await screen.findByText("Posting isn't available right now."),
    ).toBeVisible();
    expect(screen.getByLabelText("Body")).toHaveValue(
      "Anyone heading to Waltham?",
    );
    expect(screen.getByRole("button", { name: "Post" })).toBeDisabled();
  });
});

describe("the reply composer", () => {
  const openThread = async () => {
    mockRouter.query = { postId: "post-1" };
    renderPage(<ThreadPage />);
    expect(await screen.findByLabelText("Add a reply")).toBeVisible();
  };

  const postReply = () => screen.getByRole("button", { name: "Post reply" });

  it("is postable with a reply that fits exactly", async () => {
    await openThread();
    type("Add a reply", "x".repeat(COMMENT_CONTENT_MAX_LENGTH));

    expect(postReply()).toBeEnabled();
  });

  it("will not post a reply once the counter reads -1", async () => {
    await openThread();
    type("Add a reply", "x".repeat(COMMENT_CONTENT_MAX_LENGTH + 1));

    expect(screen.getByText("-1 characters left")).toBeVisible();
    expect(postReply()).toBeDisabled();
  });

  it("shows a sentence, not the issue list, when the router refuses the reply", async () => {
    fns.createComment.mockRejectedValue(new Error(ZOD_DUMP));
    await openThread();
    type("Add a reply", "Count me in.");
    fireEvent.click(postReply());

    expect(await screen.findByText(SUBMISSION_SENTENCE)).toBeVisible();
    expectNoSerializedError();
  });
});

/**
 * Not a composer, but the same gate: `editDraftState` measured the trimmed
 * title, so a title padded past the limit kept Save live and the counter at 0.
 */
describe("the post editor", () => {
  it("will not save a title padded past its limit, and counts the padding", async () => {
    fns.byId.mockResolvedValue({ ...POST, viewerIsAuthor: true });
    mockRouter.query = { postId: "post-1" };
    renderPage(<ThreadPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));

    type("Title", `${"x".repeat(POST_TITLE_MAX_LENGTH)} `);

    expect(screen.getByText("-1 characters left")).toBeVisible();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
  });
});
