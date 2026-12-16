import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import SearchPage from "../../pages/community/search";
import type { PublicPost } from "../../server/community/content/public";

/**
 * Search results, read by a student who has no handle yet (SCRUM-820).
 *
 * SCRUM-797 gave the feed a `HandlePrompt`. Search renders the same `PostRow`
 * with the same disabled vote and save, but it had no prompt. A student whose
 * first Community page was a result, from the shell's search box or a shared
 * link, still had only a tooltip to explain them. `handlePrompt.test.tsx`
 * covers the component's focus handling. This file checks that the search
 * page draws the prompt and that a claim made from it enables the results'
 * controls.
 */

const fns = {
  me: jest.fn(),
  categories: jest.fn(),
  list: jest.fn(),
  claim: jest.fn(),
  choices: jest.fn(),
};

jest.mock("../../utils/trpc", () =>
  require("../../testing/trpcHarness").buildTrpcMock({
    "community.profiles.me": { query: () => fns.me() },
    "community.posts.categories": { query: () => fns.categories() },
    "community.posts.list": { infiniteQuery: () => fns.list() },
    "community.profiles.create": {
      mutation: (variables: unknown) => fns.claim(variables),
    },
    "community.profiles.handleChoices": { query: () => fns.choices() },
    // Rendered by every row, never pressed here.
    "community.votes.vote": { inertMutation: true },
    "community.votes.unvote": { inertMutation: true },
    "community.saved.save": { inertMutation: true },
    "community.saved.unsave": { inertMutation: true },
    "community.reports.create": { inertMutation: true },
  }),
);

const mockRouter = {
  query: { q: "kendall" } as Record<string, string>,
  pathname: "/community/search",
  asPath: "/community/search?q=kendall",
  isReady: true,
  push: jest.fn(),
  replace: jest.fn(),
  events: { on: jest.fn(), off: jest.fn(), emit: jest.fn() },
};
jest.mock("next/router", () => ({ useRouter: () => mockRouter }));

jest.mock("../Header", () => ({ __esModule: true, default: () => null }));
jest.mock("../../pages/api/auth/[...nextauth]", () => ({ authOptions: {} }));
jest.mock("next-auth", () => ({ getServerSession: jest.fn() }));

const MEMBER = { handle: "QuietHusky42", memberSince: "2026-12" };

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

const BANNER =
  "You can read everything here. To post, vote, save or report, you need a handle.";

beforeEach(() => {
  for (const fn of Object.values(fns)) fn.mockReset();
  fns.me.mockResolvedValue(null);
  fns.categories.mockResolvedValue([]);
  fns.list.mockResolvedValue({ posts: [POST], nextCursor: null });
  fns.claim.mockResolvedValue(MEMBER);
  fns.choices.mockResolvedValue({
    firstName: "Jonathan",
    pseudonym: MEMBER.handle,
  });
});

const renderSearch = () =>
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
      <SearchPage />
    </QueryClientProvider>,
  );

const upvote = () => screen.getByRole("button", { name: /^Upvote/ });
const save = () => screen.getByRole("button", { name: "Save this post" });

describe("search results, for a student without a handle", () => {
  it("says why vote and save are off, above the results", async () => {
    renderSearch();

    expect(await screen.findByText(BANNER)).toBeInTheDocument();
    await screen.findByText(POST.title);
    expect(upvote()).toBeDisabled();
    expect(save()).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: "Report this post" }),
    ).not.toBeInTheDocument();
  });

  it("reaches the handle gate in one press, without leaving the results", async () => {
    const user = userEvent.setup();
    renderSearch();

    await user.click(
      await screen.findByRole("button", { name: "Choose a handle" }),
    );

    expect(
      screen.getByRole("heading", {
        name: "Choose a handle to post, vote, save and report",
      }),
    ).toBeInTheDocument();
    // Focus lands on the gate's heading, which a screen reader announces as
    // the step, and which exists before the gate's options have loaded.
    expect(
      screen.getByRole("heading", {
        name: "Choose a handle to post, vote, save and report",
      }),
    ).toHaveFocus();
    expect(screen.getByText(POST.title)).toBeInTheDocument();
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  it("enables vote, save and report on the results once a handle is claimed", async () => {
    const user = userEvent.setup();
    renderSearch();

    await user.click(
      await screen.findByRole("button", { name: "Choose a handle" }),
    );
    fns.me.mockResolvedValue(MEMBER);
    await user.click(
      await screen.findByRole("radio", {
        name: `Use a pseudonym: ${MEMBER.handle}`,
      }),
    );
    await user.click(screen.getByRole("button", { name: "Claim handle" }));

    const confirmation = await screen.findByRole("status");
    expect(confirmation).toHaveTextContent(`You're in as ${MEMBER.handle}.`);
    expect(confirmation).toHaveFocus();

    expect(fns.claim).toHaveBeenCalledWith({
      kind: "pseudonym",
      handle: MEMBER.handle,
    });
    expect(upvote()).toBeEnabled();
    expect(save()).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Report this post" }),
    ).toBeInTheDocument();
  });
});

describe("search results, for a member", () => {
  it("draws no prompt", async () => {
    fns.me.mockResolvedValue(MEMBER);
    renderSearch();

    await screen.findByText(POST.title);
    await waitFor(() => expect(upvote()).toBeEnabled());
    expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
  });
});
