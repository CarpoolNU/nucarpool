import { render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import FeedPage from "../../pages/community/index";
import ThreadPage from "../../pages/community/[postId]";
import type {
  PublicCategory,
  PublicPost,
} from "../../server/community/content/public";

/**
 * The category a post is labelled with, on a feed row and a thread header
 * (SCRUM-814).
 *
 * Both used to print `categorySlug`, so a reader saw `gas-prices` under a
 * filter tab that said "Gas prices". The label now comes from `categoryName`,
 * which the server resolves from the same row as the slug.
 *
 * **Why the name is on the post and not looked up here.** The feed already
 * loads `posts.categories`, and mapping slug to name through it looks
 * equivalent. It is not: that query is the *active* categories, so a post in
 * a retired one (SCRUM-690) would have nothing to look up and fall back to its
 * slug. The retired cases below reproduce that by leaving the post's category
 * out of `posts.categories` entirely, which is what retiring does.
 */

const fns = {
  me: jest.fn(),
  categories: jest.fn(),
  list: jest.fn(),
  byId: jest.fn(),
  comments: jest.fn(),
};

jest.mock("../../utils/trpc", () =>
  require("../../testing/trpcHarness").buildTrpcMock({
    "community.profiles.me": { query: () => fns.me() },
    "community.posts.categories": { query: () => fns.categories() },
    "community.posts.list": { infiniteQuery: () => fns.list() },
    "community.posts.byId": { query: () => fns.byId() },
    "community.comments.list": { infiniteQuery: () => fns.comments() },
    // Rendered by the rows and the thread, never pressed here.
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

// As in `composers.test.tsx`: the header reads the session, and the page
// guard loads the NextAuth server config. Neither is what this is about.
jest.mock("../Header", () => ({ __esModule: true, default: () => null }));
jest.mock("../../pages/api/auth/[...nextauth]", () => ({ authOptions: {} }));
jest.mock("next-auth", () => ({ getServerSession: jest.fn() }));

const GAS_PRICES: PublicCategory = {
  slug: "gas-prices",
  name: "Gas prices",
  description: "Where it's cheap this week.",
};
const COMMUTING: PublicCategory = {
  slug: "commuting",
  name: "Commuting",
  description: "",
};

const POST: PublicPost = {
  id: "post-1",
  title: "Cheapest gas near Mission Hill",
  content: "Shell on Huntington was $3.09 this morning.",
  categorySlug: GAS_PRICES.slug,
  categoryName: GAS_PRICES.name,
  author: { handle: "avery" },
  voteCount: 3,
  commentCount: 0,
  viewerHasVoted: false,
  viewerHasSaved: false,
  viewerIsAuthor: false,
  dateCreated: new Date("2026-11-30T15:00:00Z"),
  edited: false,
};

beforeEach(() => {
  for (const fn of Object.values(fns)) fn.mockReset();
  mockRouter.query = {};
  fns.me.mockResolvedValue({ handle: "viewer", memberSince: "2026-10" });
  fns.categories.mockResolvedValue([GAS_PRICES, COMMUTING]);
  fns.list.mockResolvedValue({ posts: [POST], nextCursor: null });
  fns.byId.mockResolvedValue(POST);
  fns.comments.mockResolvedValue({ comments: [], nextCursor: null });
});

const renderPage = (page: ReactElement) =>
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
      {page}
    </QueryClientProvider>,
  );

/**
 * The feed row for {@link POST}. Scoped to the row because the filter tabs
 * above it show the same category name, and finding it there would prove
 * nothing about the row.
 */
const feedRow = async () => {
  const title = await screen.findByRole("link", { name: POST.title });
  const row = title.closest("li");
  if (!row) throw new Error("the post title is not inside a list row");
  return within(row);
};

/** The thread's byline, the line under its `h1`. */
const threadByline = async () => {
  const heading = await screen.findByRole("heading", {
    level: 1,
    name: POST.title,
  });
  const byline = heading.nextElementSibling;
  if (!(byline instanceof HTMLElement)) {
    throw new Error("the thread heading has no byline after it");
  }
  return within(byline);
};

describe("a feed row's category label", () => {
  it("is the category's name, not its slug", async () => {
    renderPage(<FeedPage />);

    const row = await feedRow();

    expect(row.getByText("Gas prices")).toBeInTheDocument();
    expect(row.queryByText("gas-prices")).not.toBeInTheDocument();
  });

  it("is still the name when the category is retired", async () => {
    // Retired: no longer offered, so not among the categories the feed loads.
    fns.categories.mockResolvedValue([COMMUTING]);
    renderPage(<FeedPage />);

    const row = await feedRow();

    expect(row.getByText("Gas prices")).toBeInTheDocument();
    expect(row.queryByText("gas-prices")).not.toBeInTheDocument();
  });
});

describe("a thread header's category label", () => {
  beforeEach(() => {
    mockRouter.query = { postId: POST.id };
  });

  it("is the category's name, not its slug", async () => {
    renderPage(<ThreadPage />);

    const byline = await threadByline();

    expect(byline.getByText("Gas prices")).toBeInTheDocument();
    expect(byline.queryByText("gas-prices")).not.toBeInTheDocument();
  });

  it("is still the name when the category is retired", async () => {
    fns.categories.mockResolvedValue([COMMUTING]);
    renderPage(<ThreadPage />);

    const byline = await threadByline();

    expect(byline.getByText("Gas prices")).toBeInTheDocument();
    expect(byline.queryByText("gas-prices")).not.toBeInTheDocument();
  });
});
