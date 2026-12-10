import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode, type ReactNode } from "react";
import { resetTrpcSpies } from "../../testing/trpcHarness";
import type {
  ModeratorThread,
  ModeratorThreadComment,
  ModeratorThreadPost,
} from "../../server/community/content/public";
import { ModeratorThreadView } from "./moderatorThreadView";

/**
 * The moderator view of a reported thread (SCRUM-819), on a real React Query
 * client through `buildTrpcMock`.
 *
 * `moderation.thread` is a mutation because every call writes an audit row, so
 * the count of calls is the count of audit rows. Several tests here are about
 * that number rather than about what is drawn.
 */

const threadFn = jest.fn();

jest.mock("../../utils/trpc", () =>
  require("../../testing/trpcHarness").buildTrpcMock({
    "community.moderation.thread": {
      mutation: (variables: unknown) => threadFn(variables),
    },
  }),
);

const renderView = (postId = "post-1", { strict = false } = {}) => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  const tree = <ModeratorThreadView postId={postId} />;
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
};

const post = (overrides: Partial<ModeratorThreadPost> = {}) => ({
  id: "post-1",
  title: "Best lot near ISEC?",
  content: "Under $10 a day ideally.",
  categorySlug: "parking",
  categoryName: "Parking",
  author: { handle: "HuskyCommuter" },
  voteCount: 3,
  commentCount: 2,
  dateCreated: new Date("2026-02-01T00:00:00.000Z"),
  edited: false,
  hidden: false,
  ...overrides,
});

const reply = (
  overrides: Partial<ModeratorThreadComment> = {},
): ModeratorThreadComment => ({
  id: "comment-1",
  content: "Try the West Village garage.",
  author: { handle: "Parker" },
  dateCreated: new Date("2026-02-01T00:01:00.000Z"),
  edited: false,
  hidden: false,
  ...overrides,
});

const thread = (overrides: Partial<ModeratorThread> = {}): ModeratorThread => ({
  post: post(),
  comments: [],
  nextCursor: null,
  ...overrides,
});

const trpcError = (code: string, message: string) =>
  Object.assign(new Error(message), { data: { code } });

beforeEach(() => {
  threadFn.mockReset();
  resetTrpcSpies();
});

describe("ModeratorThreadView", () => {
  it("reads the thread once, for this post, and shows it", async () => {
    threadFn.mockResolvedValue(thread());

    renderView("post-1");

    expect(
      await screen.findByRole("heading", { name: "Best lot near ISEC?" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Under $10 a day ideally.")).toBeInTheDocument();
    expect(screen.getByText("HuskyCommuter")).toBeInTheDocument();
    expect(threadFn).toHaveBeenCalledTimes(1);
    expect(threadFn).toHaveBeenCalledWith({ postId: "post-1" });
  });

  it("says it is the moderator view, and that opening it is recorded", async () => {
    threadFn.mockResolvedValue(thread());

    renderView();

    const banner = await screen.findByRole("note");
    expect(banner).toHaveTextContent(/moderator view/i);
    expect(banner).toHaveTextContent(/audit log/i);
  });

  /**
   * StrictMode runs a mount effect twice in development. A second call would
   * be a second audit row for one click, which is the failure the read being
   * a mutation was chosen to avoid.
   */
  it("reads once under StrictMode too, so one visit writes one audit row", async () => {
    threadFn.mockResolvedValue(thread());

    renderView("post-1", { strict: true });

    await screen.findByRole("heading", { name: "Best lot near ISEC?" });
    expect(threadFn).toHaveBeenCalledTimes(1);
  });

  describe("the hidden marker", () => {
    it("marks a hidden post as hidden", async () => {
      threadFn.mockResolvedValue(thread({ post: post({ hidden: true }) }));

      renderView();

      const article = await screen.findByRole("article");
      expect(within(article).getByText("Hidden")).toBeInTheDocument();
    });

    it("does not mark a visible post", async () => {
      threadFn.mockResolvedValue(thread());

      renderView();

      const article = await screen.findByRole("article");
      expect(within(article).queryByText("Hidden")).not.toBeInTheDocument();
    });

    it("marks the hidden reply, and only that one", async () => {
      threadFn.mockResolvedValue(
        thread({
          comments: [
            reply({ id: "c1", content: "Try the West Village garage." }),
            reply({
              id: "c2",
              content: "Buy my parking pass, DM me",
              hidden: true,
            }),
          ],
        }),
      );

      renderView();

      const items = await screen.findAllByRole("listitem");
      expect(items).toHaveLength(2);
      expect(within(items[0]!).queryByText("Hidden")).not.toBeInTheDocument();
      expect(within(items[1]!).getByText("Hidden")).toBeInTheDocument();
      expect(
        within(items[1]!).getByText("Buy my parking pass, DM me"),
      ).toBeInTheDocument();
    });

    it("heads the replies with the visible count, which leaves out the hidden ones it lists", async () => {
      // `commentCount` counts what a student can see (SCRUM-806), and this
      // view shows hidden replies too, so the heading says which it counts.
      threadFn.mockResolvedValue(
        thread({
          post: post({ commentCount: 1 }),
          comments: [
            reply({ id: "c1" }),
            reply({ id: "c2", content: "Hidden one", hidden: true }),
          ],
        }),
      );

      renderView();

      expect(
        await screen.findByRole("heading", { name: "1 visible reply" }),
      ).toBeInTheDocument();
    });
  });

  it("is read-only: no reply box, and no vote, save or report control", async () => {
    threadFn.mockResolvedValue(thread({ comments: [reply()] }));

    renderView();

    await screen.findByRole("heading", { name: "Best lot near ISEC?" });
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /vote|save|report|reply/i }),
    ).not.toBeInTheDocument();
  });

  it("loads more replies from the cursor, and appends them", async () => {
    threadFn
      .mockResolvedValueOnce(
        thread({ comments: [reply({ id: "c1" })], nextCursor: "cursor-1" }),
      )
      .mockResolvedValueOnce(
        thread({
          comments: [reply({ id: "c2", content: "Columbus garage." })],
          nextCursor: null,
        }),
      );

    renderView("post-1");

    await userEvent.click(
      await screen.findByRole("button", { name: "Load more replies" }),
    );

    expect(await screen.findByText("Columbus garage.")).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(threadFn).toHaveBeenLastCalledWith({
      postId: "post-1",
      cursor: "cursor-1",
    });
    expect(
      screen.queryByRole("button", { name: "Load more replies" }),
    ).not.toBeInTheDocument();
  });

  it("says there are no replies on a thread without any", async () => {
    threadFn.mockResolvedValue(thread({ comments: [] }));

    renderView();

    expect(await screen.findByText("No replies.")).toBeInTheDocument();
  });

  describe("refusals and failures", () => {
    it("says the post is gone when the server answers NOT_FOUND", async () => {
      threadFn.mockRejectedValue(trpcError("NOT_FOUND", "not found"));

      renderView();

      expect(
        await screen.findByText("This post isn't available"),
      ).toBeInTheDocument();
    });

    it("shows the server's refusal to someone who is not a moderator", async () => {
      threadFn.mockRejectedValue(
        trpcError("FORBIDDEN", "Only moderators can do that."),
      );

      renderView();

      expect(
        await screen.findByText("Only moderators can do that."),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: /try again/i }),
      ).not.toBeInTheDocument();
    });

    it("offers a retry on any other failure, and the retry reads again", async () => {
      threadFn
        .mockRejectedValueOnce(trpcError("INTERNAL_SERVER_ERROR", "boom"))
        .mockResolvedValueOnce(thread());

      renderView();

      await userEvent.click(
        await screen.findByRole("button", { name: /try again/i }),
      );

      expect(
        await screen.findByRole("heading", { name: "Best lot near ISEC?" }),
      ).toBeInTheDocument();
      expect(threadFn).toHaveBeenCalledTimes(2);
    });
  });
});
