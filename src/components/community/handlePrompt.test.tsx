import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import FeedPage from "../../pages/community/index";
import type { PublicPost } from "../../server/community/content/public";

/**
 * The feed, read by a student who has no handle yet (SCRUM-797).
 *
 * Before this, the student's vote and save were disabled, Report was missing,
 * and the only explanation was a `title` tooltip that a phone cannot show.
 * Nothing on the page led to the handle gate. The acceptance criterion is one
 * tap from the feed to the gate. So each case renders the real feed page
 * through the shared harness, as `communityAccessibility.test.tsx` does, and
 * presses what a student would press.
 *
 * jsdom has no viewport, so "mobile and desktop" is covered by construction
 * rather than by a second render: the prompt is the same button at every
 * width, with no hover or breakpoint between the student and the gate.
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

// As in `composers.test.tsx`: the header reads the session, and the page
// guard loads the NextAuth server config. Neither is what this is about.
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

const renderFeed = () =>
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
      <FeedPage />
    </QueryClientProvider>,
  );

const upvote = () => screen.getByRole("button", { name: /^Upvote/ });
const save = () => screen.getByRole("button", { name: "Save this post" });
const chooseHandle = () =>
  screen.getByRole("button", { name: "Choose a handle" });

describe("the feed, for a student without a handle", () => {
  it("says why vote and save are off, on the page rather than in a tooltip", async () => {
    renderFeed();

    expect(await screen.findByText(BANNER)).toBeInTheDocument();
    // The controls stay as they were. The banner is their explanation.
    expect(upvote()).toBeDisabled();
    expect(save()).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: "Report this post" }),
    ).not.toBeInTheDocument();
  });

  it("reaches the handle gate in one press, without leaving the feed", async () => {
    const user = userEvent.setup();
    renderFeed();

    await user.click(
      await screen.findByRole("button", { name: "Choose a handle" }),
    );

    expect(
      screen.getByRole("heading", {
        name: "Choose a handle to post, vote, save and report",
      }),
    ).toBeInTheDocument();
    // The field takes focus, so the next keystroke is the handle.
    // Focus lands on the gate's heading, which a screen reader announces as
    // the step, and which exists before the gate's options have loaded.
    expect(
      screen.getByRole("heading", {
        name: "Choose a handle to post, vote, save and report",
      }),
    ).toHaveFocus();
    // Still the feed: the post is on screen and nothing navigated.
    expect(screen.getByText(POST.title)).toBeInTheDocument();
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  it("puts focus back on the banner's button when the gate is put away", async () => {
    const user = userEvent.setup();
    renderFeed();

    await user.click(
      await screen.findByRole("button", { name: "Choose a handle" }),
    );
    await user.click(screen.getByRole("button", { name: "Not now" }));

    expect(screen.getByText(BANNER)).toBeInTheDocument();
    expect(chooseHandle()).toHaveFocus();
  });

  it("returns to the feed with vote and save on once a handle is claimed", async () => {
    const user = userEvent.setup();
    renderFeed();

    await user.click(
      await screen.findByRole("button", { name: "Choose a handle" }),
    );
    // The next read of `profiles.me` is the one after the claim.
    fns.me.mockResolvedValue(MEMBER);
    await user.click(
      await screen.findByRole("radio", {
        name: `Use a pseudonym: ${MEMBER.handle}`,
      }),
    );
    await user.click(screen.getByRole("button", { name: "Claim handle" }));

    const confirmation = await screen.findByRole("status");
    expect(confirmation).toHaveTextContent(
      `You're in as ${MEMBER.handle}. You can now post, vote, save and report.`,
    );
    // Focus is not dropped on `<body>` when the gate unmounts.
    expect(confirmation).toHaveFocus();

    expect(fns.claim).toHaveBeenCalledWith({
      kind: "pseudonym",
      handle: MEMBER.handle,
    });
    expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
    expect(upvote()).toBeEnabled();
    expect(save()).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Report this post" }),
    ).toBeInTheDocument();
  });
});

describe("the feed, for everyone else", () => {
  it("draws no prompt for a member", async () => {
    fns.me.mockResolvedValue(MEMBER);
    renderFeed();

    await screen.findByText(POST.title);
    await waitFor(() => expect(upvote()).toBeEnabled());
    expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Choose a handle" }),
    ).not.toBeInTheDocument();
  });

  it("draws no prompt while it does not yet know who is reading", async () => {
    // Held, so the feed renders with `profiles.me` still in flight. A member
    // must not see the banner flash up before their handle arrives.
    fns.me.mockReturnValue(new Promise(() => undefined));
    renderFeed();

    await screen.findByText(POST.title);
    expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
  });
});
