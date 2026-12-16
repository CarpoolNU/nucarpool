import { act, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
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
 * Back puts every paged Community list where the reader left it, not only the
 * feed (SCRUM-821).
 *
 * SCRUM-798 gave `CommunityShell` its scroll memory, but a page restores only
 * when it passes `restoreScrollWhen`, and only the feed did. Search results,
 * the saved list, a profile's posts and a thread's replies are paged lists in
 * the same inner column, so Back from a thread landed them at the top. Each
 * case below fails if its page stops opting in.
 *
 * **What this can and cannot show** is what `feedScrollRestore.test.tsx`
 * says: jsdom does no layout, so `scrollTop` is replaced with a stored number
 * and these cases test what the page writes and when. They do not test
 * whether a browser shows the right row. History is driven the same way, by
 * writing Next's `{ key, as }` state with `replaceState`.
 */

jest.mock("next/router", () =>
  require("../../testing/nextRouterStub").buildRouterMock(),
);

import {
  resetRouterSpies,
  routerSpies,
  routerState,
} from "../../testing/nextRouterStub";

const fns = {
  me: jest.fn(),
  categories: jest.fn(),
  list: jest.fn(),
  saved: jest.fn(),
  byHandle: jest.fn(),
  profilePosts: jest.fn(),
  byId: jest.fn(),
  comments: jest.fn(),
};

jest.mock("../../utils/trpc", () =>
  require("../../testing/trpcHarness").buildTrpcMock({
    "community.profiles.me": { query: () => fns.me() },
    "community.posts.categories": { query: () => fns.categories() },
    "community.posts.list": { infiniteQuery: () => fns.list() },
    "community.saved.list": { infiniteQuery: () => fns.saved() },
    "community.profiles.byHandle": { query: () => fns.byHandle() },
    "community.profiles.posts": { infiniteQuery: () => fns.profilePosts() },
    "community.posts.byId": { query: () => fns.byId() },
    "community.comments.list": { infiniteQuery: () => fns.comments() },
    // Rendered by the rows and the thread, never called here.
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

// `CommunityShell` renders the app header, which reads the session and its own
// queries. None of that is what this suite is about.
jest.mock("../Header", () => ({ __esModule: true, default: () => null }));
jest.mock("../../pages/api/auth/[...nextauth]", () => ({ authOptions: {} }));
jest.mock("next-auth", () => ({ getServerSession: jest.fn() }));

/** The real policy object, past this file's own mock of the module. */
const { defaultQueryOptions } = jest.requireActual("../../utils/trpc");

// --- scrollTop as a stored number -------------------------------------------

const positions = new WeakMap<Element, number>();
const original = Object.getOwnPropertyDescriptor(
  Element.prototype,
  "scrollTop",
);

beforeAll(() => {
  Object.defineProperty(Element.prototype, "scrollTop", {
    configurable: true,
    get(this: Element) {
      return positions.get(this) ?? 0;
    },
    set(this: Element, value: number) {
      positions.set(this, value);
    },
  });
});

afterAll(() => {
  if (original) Object.defineProperty(Element.prototype, "scrollTop", original);
});

// --- history and navigation -------------------------------------------------

type Route = { as: string; query: Record<string, string> };

/** Puts the history entry Next's router would have written on screen. */
const onEntry = (key: string, { as, query }: Route) => {
  window.history.replaceState({ __N: true, key, as, url: as }, "", as);
  routerState().asPath = as;
  routerState().query = query;
};

/** Fires `routeChangeStart` the way Next's router does. */
const leaveFor = (url: string) => {
  act(() => {
    routerSpies().events.emit("routeChangeStart", url, { shallow: false });
  });
};

/** The scrolling column: the parent of the page's `<main>`. */
const column = () => screen.getByRole("main").parentElement!;

const freshClient = () =>
  new QueryClient({ defaultOptions: { queries: defaultQueryOptions } });

const withClient = (client: QueryClient, ui: ReactElement) => (
  <QueryClientProvider client={client}>{ui}</QueryClientProvider>
);

/** Never answers: the refetch SCRUM-779 starts on return, left in flight. */
const pending = () => new Promise<never>(() => {});

/**
 * Visits `ui` at `route` under entry `k1`, scrolls it to 1800 once `lastRow`
 * is on screen, opens `away` by link, then presses Back. Returns once the page
 * has rendered again on `k1` with its cache intact.
 *
 * `refetching` is the list's query fn, which is switched to a request that
 * never answers before the return. A restore that waited for the refetch
 * would leave the page at the top.
 */
const scrollAwayAndBack = async ({
  ui,
  route,
  lastRow,
  away,
  refetching,
}: {
  ui: ReactElement;
  route: Route;
  lastRow: string;
  away: Route;
  refetching: jest.Mock;
}) => {
  const client = freshClient();
  onEntry("k1", route);

  const visit = render(withClient(client, ui));
  expect(await screen.findByText(lastRow)).toBeInTheDocument();
  column().scrollTop = 1800;
  leaveFor(away.as);
  visit.unmount();
  onEntry("k2", away);

  refetching.mockReturnValue(pending());
  onEntry("k1", route);
  render(withClient(client, ui));

  // The cached rows are what make the column tall enough to restore into.
  expect(screen.getByText(lastRow)).toBeInTheDocument();
};

// --- fixtures ---------------------------------------------------------------

const MEMBER = { handle: "viewer", memberSince: "2026-10" };

const post = (n: number): PublicPost => ({
  id: `post-${n}`,
  title: `Post number ${n}`,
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
});

const page = (
  from: number,
  nextCursor: string | null = null,
  length = 20,
): PostPage => ({
  posts: Array.from({ length }, (_, i) => post(from + i)),
  nextCursor,
});

const comment = (n: number): PublicComment => ({
  id: `comment-${n}`,
  content: `Reply number ${n}`,
  author: { handle: "avery" },
  dateCreated: new Date("2026-11-30T16:00:00Z"),
  edited: false,
  viewerIsAuthor: false,
});

const THREAD: Route = {
  as: "/community/post-15",
  query: { postId: "post-15" },
};

beforeEach(() => {
  resetRouterSpies();
  window.sessionStorage.clear();
  for (const fn of Object.values(fns)) fn.mockReset();
  fns.me.mockResolvedValue(MEMBER);
  fns.categories.mockResolvedValue([]);
});

// --- the pages --------------------------------------------------------------

describe("Back from a thread", () => {
  it("puts search results where the reader left them", async () => {
    fns.list.mockResolvedValueOnce(page(1));

    await scrollAwayAndBack({
      ui: <SearchPage />,
      route: { as: "/community/search?q=zipcar", query: { q: "zipcar" } },
      lastRow: "Post number 20",
      away: THREAD,
      refetching: fns.list,
    });

    expect(column().scrollTop).toBe(1800);
  });

  it("puts the saved list where the reader left it", async () => {
    fns.saved.mockResolvedValueOnce(page(1));

    await scrollAwayAndBack({
      ui: <SavedPage />,
      route: { as: "/community/saved", query: {} },
      lastRow: "Post number 20",
      away: THREAD,
      refetching: fns.saved,
    });

    expect(column().scrollTop).toBe(1800);
  });

  it("puts a profile's posts where the reader left them", async () => {
    fns.byHandle.mockResolvedValue({ handle: "avery", memberSince: "2026-09" });
    fns.profilePosts.mockResolvedValueOnce(page(1));

    await scrollAwayAndBack({
      ui: <ProfilePage />,
      route: { as: "/community/u/avery", query: { handle: "avery" } },
      lastRow: "Post number 20",
      away: THREAD,
      refetching: fns.profilePosts,
    });

    expect(column().scrollTop).toBe(1800);
  });
});

describe("Back from a profile", () => {
  it("puts a thread's replies where the reader left them", async () => {
    fns.byId.mockResolvedValue(post(15));
    fns.comments.mockResolvedValueOnce({
      comments: Array.from({ length: 20 }, (_, i) => comment(i + 1)),
      nextCursor: null,
    });

    await scrollAwayAndBack({
      ui: <ThreadPage />,
      route: THREAD,
      lastRow: "Reply number 20",
      away: { as: "/community/u/avery", query: { handle: "avery" } },
      refetching: fns.comments,
    });

    expect(column().scrollTop).toBe(1800);
  });
});

describe("the saved list", () => {
  it("does not restore until the drain past empty pages has finished", async () => {
    // Saved once at 1800, as if the reader had scrolled there and left.
    const route: Route = { as: "/community/saved", query: {} };
    fns.saved.mockResolvedValueOnce(page(1));
    const client = freshClient();
    onEntry("k1", route);
    const visit = render(withClient(client, <SavedPage />));
    expect(await screen.findByText("Post number 20")).toBeInTheDocument();
    column().scrollTop = 1800;
    leaveFor(THREAD.as);
    visit.unmount();

    // Back after the cache was collected. The first page comes back with no
    // readable posts and a cursor, so the page drains forward to the next.
    let serveNext: (next: PostPage) => void = () => undefined;
    fns.saved.mockReset();
    fns.saved.mockResolvedValueOnce(page(1, "cursor-2", 0)).mockReturnValueOnce(
      new Promise<PostPage>((resolve) => {
        serveNext = resolve;
      }),
    );
    onEntry("k1", route);
    render(withClient(freshClient(), <SavedPage />));

    // Mid-drain the column holds only "Loading…". A real browser would clamp
    // a restore here to zero, and the restore runs once, so it must wait.
    await waitFor(() => expect(fns.saved).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(column().scrollTop).toBe(0);

    await act(async () => serveNext(page(1)));
    expect(await screen.findByText("Post number 20")).toBeInTheDocument();
    expect(column().scrollTop).toBe(1800);
  });
});
