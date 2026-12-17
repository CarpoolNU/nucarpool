import { act, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useRef } from "react";
import FeedPage from "../../pages/community/index";
import type { PublicPost } from "../../server/community/content/public";
import type { PostPage } from "../../server/community/content/service";
import { useScrollMemory } from "./scrollMemory";

/**
 * Back from a thread puts the feed where the reader left it (SCRUM-798).
 *
 * **What this can and cannot show.** jsdom does no layout. An element's
 * `scrollTop` reads 0 whatever is written to it, and nothing clamps it to the
 * content's height. So the prototype's `scrollTop` is replaced below with a
 * plain stored number. That makes this suite a test of *what the code writes
 * and when*: which entry a position is filed under, that the restore waits
 * for the list, that it happens once. Whether the browser then shows the
 * right row needs a real browser. The e2e step for that belongs to the
 * Community journey SCRUM-782 will add.
 *
 * History is driven through `window.history.replaceState`, writing the same
 * `{ key, as }` shape Next's router writes. The router itself is the shared
 * stub, whose `events` is a working emitter.
 */

jest.mock("next/router", () =>
  require("../../testing/nextRouterStub").buildRouterMock({
    pathname: "/community",
    asPath: "/community",
  }),
);

import {
  resetRouterSpies,
  routeHandlers,
  routerSpies,
  routerState,
} from "../../testing/nextRouterStub";

const fns = {
  me: jest.fn(),
  categories: jest.fn(),
  list: jest.fn(),
};

jest.mock("../../utils/trpc", () =>
  require("../../testing/trpcHarness").buildTrpcMock({
    "community.profiles.me": { query: () => fns.me() },
    "community.posts.categories": { query: () => fns.categories() },
    "community.posts.list": { infiniteQuery: () => fns.list() },
    // Rendered by the rows and the handle prompt, never called here.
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

/** Puts the history entry Next's router would have written on screen. */
const onEntry = (key: string, as: string) => {
  window.history.replaceState({ __N: true, key, as, url: as }, "", as);
  routerState().asPath = as;
};

/** Fires `routeChangeStart` the way Next's router does. */
const leaveFor = (url: string) => {
  act(() => {
    routerSpies().events.emit("routeChangeStart", url, { shallow: false });
  });
};

beforeEach(() => {
  resetRouterSpies();
  window.sessionStorage.clear();
  onEntry("k1", "/community");
});

// --- the hook on its own ----------------------------------------------------

let column: HTMLDivElement | null = null;

const Host = ({ ready }: { ready: boolean }) => {
  const ref = useRef<HTMLDivElement>(null);
  useScrollMemory(ref, ready);
  return (
    <div
      ref={(element) => {
        ref.current = element;
        column = element;
      }}
    />
  );
};

const scrolled = () => column?.scrollTop;

/** Visits the feed at `k1`, scrolls it, and opens a thread by link. */
const readFeedThenOpenThread = (top: number) => {
  const visit = render(<Host ready />);
  column!.scrollTop = top;
  // A link: `routeChangeStart` fires while history is still on the feed.
  leaveFor("/community/45");
  visit.unmount();
  onEntry("k2", "/community/45");
};

describe("useScrollMemory", () => {
  it("puts the column back where it was on Back", () => {
    readFeedThenOpenThread(2400);

    // Back: the browser restores the feed's entry, key and all.
    onEntry("k1", "/community");
    render(<Host ready />);

    expect(scrolled()).toBe(2400);
  });

  it("waits for the page to say its content is on screen", () => {
    readFeedThenOpenThread(2400);

    onEntry("k1", "/community");
    const back = render(<Host ready={false} />);
    // Restoring into a column with only "Loading posts…" in it would be
    // clamped to zero by a real browser, and the position lost.
    expect(scrolled()).toBe(0);

    back.rerender(<Host ready />);
    expect(scrolled()).toBe(2400);
  });

  it("restores once, and leaves the reader alone after that", () => {
    readFeedThenOpenThread(2400);

    onEntry("k1", "/community");
    const back = render(<Host ready />);
    column!.scrollTop = 2600;

    // A refetch or a "Load more" that passes through a not-ready render.
    back.rerender(<Host ready={false} />);
    back.rerender(<Host ready />);

    expect(scrolled()).toBe(2600);
  });

  it("opens at the top on a fresh visit to the same URL", () => {
    readFeedThenOpenThread(2400);

    // The thread's "Community" link: a push, which gets a new key.
    onEntry("k3", "/community");
    render(<Host ready />);

    expect(scrolled()).toBe(0);
  });

  it("does not hand a thread's position to the feed that replaced it", () => {
    // The thread's delete flow calls `router.replace("/community")`, which
    // keeps the entry's key.
    onEntry("k2", "/community/45");
    const thread = render(<Host ready />);
    column!.scrollTop = 900;
    leaveFor("/community");
    thread.unmount();

    onEntry("k2", "/community");
    render(<Host ready />);

    expect(scrolled()).toBe(0);
  });

  it("files the position under the page being left when Back fires", () => {
    // Feed at k1, thread opened at k2, Back to the feed, Forward to the
    // thread, Back again. At each popstate history has already moved on by
    // the time `routeChangeStart` fires.
    readFeedThenOpenThread(2400);
    onEntry("k1", "/community");
    const feed = render(<Host ready />);
    column!.scrollTop = 3100;

    // Forward: the browser is already on the thread's entry.
    window.history.replaceState(
      { __N: true, key: "k2", as: "/community/45", url: "/community/45" },
      "",
      "/community/45",
    );
    leaveFor("/community/45");
    feed.unmount();
    routerState().asPath = "/community/45";
    render(<Host ready />);
    // The thread did not inherit the feed's position…
    expect(scrolled()).toBe(0);

    // …and the feed kept it.
    onEntry("k1", "/community");
    render(<Host ready />);
    expect(scrolled()).toBe(3100);
  });

  it("stops listening when the page unmounts", () => {
    const { unmount } = render(<Host ready />);
    expect(routeHandlers("routeChangeStart")).toHaveLength(1);
    unmount();
    expect(routeHandlers("routeChangeStart")).toHaveLength(0);
  });
});

// --- the feed ---------------------------------------------------------------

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

const page = (from: number, nextCursor: string | null): PostPage => ({
  posts: Array.from({ length: 20 }, (_, i) => post(from + i)),
  nextCursor,
});

/** The scrolling column: the parent of the page's `<main>`. */
const feedColumn = () => screen.getByRole("main").parentElement!;

describe("the Community feed", () => {
  beforeEach(() => {
    for (const fn of Object.values(fns)) fn.mockReset();
    fns.me.mockResolvedValue({ handle: "viewer", memberSince: "2026-10" });
    fns.categories.mockResolvedValue([]);
  });

  it("is back where the reader was before the refetch on return settles", async () => {
    fns.list.mockResolvedValueOnce(page(1, null));
    const client = new QueryClient({
      defaultOptions: { queries: defaultQueryOptions },
    });
    const withClient = (
      <QueryClientProvider client={client}>
        <FeedPage />
      </QueryClientProvider>
    );

    const visit = render(withClient);
    expect(await screen.findByText("Post number 20")).toBeInTheDocument();
    feedColumn().scrollTop = 1800;
    leaveFor("/community/15");
    visit.unmount();
    onEntry("k2", "/community/15");

    // The refetch SCRUM-779 starts on return never answers here, so anything
    // that waited for it would leave the feed at the top.
    fns.list.mockReturnValue(new Promise(() => {}));
    onEntry("k1", "/community");
    render(withClient);

    expect(screen.getByText("Post number 20")).toBeInTheDocument();
    expect(feedColumn().scrollTop).toBe(1800);
    await waitFor(() => expect(fns.list).toHaveBeenCalledTimes(2));
  });

  it("opens at the top when the feed is reached by a link", async () => {
    fns.list.mockResolvedValue(page(1, null));
    const client = new QueryClient({
      defaultOptions: { queries: defaultQueryOptions },
    });
    const withClient = (
      <QueryClientProvider client={client}>
        <FeedPage />
      </QueryClientProvider>
    );

    const visit = render(withClient);
    expect(await screen.findByText("Post number 20")).toBeInTheDocument();
    feedColumn().scrollTop = 1800;
    leaveFor("/community/15");
    visit.unmount();

    onEntry("k3", "/community");
    render(withClient);

    expect(await screen.findByText("Post number 20")).toBeInTheDocument();
    expect(feedColumn().scrollTop).toBe(0);
  });
});
