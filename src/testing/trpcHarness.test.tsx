/**
 * What `buildTrpcMock` guarantees to the fifteen suites built on it.
 *
 * The harness is only worth sharing if it is worth trusting, and the one thing
 * a shared fake must not do is quietly become a *weaker* fake than the code it
 * replaced. So this file asserts against the real React Query client, through
 * the real `jest.mock` factory form, rather than against the object literal
 * `buildTrpcMock` returns.
 *
 * Mocking `../utils/trpc` here rather than calling `buildTrpcMock` directly is
 * deliberate and is itself under test: the `require`-inside-factory form and
 * the module registry the spies live in are both load-bearing, and neither is
 * exercised by a direct call. If the factory could not reach this module, or
 * reached a second copy of it, `trpcSpies` below would read spies that nothing
 * ever called and every count assertion would pass at zero.
 *
 * `enabled: false` is the measurement the whole design rests on;
 * `utils/queryStateDisabled.test.tsx` pins the same fact one layer down,
 * against React Query with no tRPC shape over it.
 */

import { renderHook, waitFor, act } from "@testing-library/react";
import {
  QueryClient,
  QueryClientProvider,
  skipToken,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  trpc as realTrpc,
  useTRPC as realUseTRPC,
  realTimeQueryOptions,
} from "../utils/trpc";
import { trpcSpies, resetTrpcSpies } from "./trpcHarness";

/**
 * The paths below are invented, not the real router's, because what is under
 * test is the *expansion* rather than any particular procedure. Reading them
 * through `AppRouter`'s types would therefore check the wrong thing and reject
 * every one of them, so the decorated type is dropped here and only here.
 */
const trpc = realTrpc as unknown as Record<string, any>;
const useTRPC = realUseTRPC as unknown as () => any;

/**
 * Deliberately varied: two depths of nesting, every hook shape, both inert
 * shapes, and one `invalidate` override that reaches the live client.
 */
jest.mock("../utils/trpc", () =>
  require("./trpcHarness").buildTrpcMock(
    {
      "user.admin.getAllUsers": {
        query: (input: unknown) => ["row", input],
      },
      "user.me": {
        query: async () => ({ id: "user-1" }),
      },
      "user.admin.getReports": {
        infiniteQuery: (input: unknown, context: { pageParam?: unknown }) => ({
          reports: [input, context.pageParam],
          nextCursor: undefined,
        }),
      },
      "user.requests.create": {
        mutation: (variables: unknown) => ({ created: variables }),
      },
      "mapbox.search": { inertQuery: true },
      // The function form, which only the classic shape can honour.
      "mapbox.geocode": {
        inertQuery: () => ({ data: "literal", error: null }),
      },
      "user.emails.sendRequestNotification": { inertMutation: true },
      // Utils-only: declared so `useUtils()` carries the path, with no hook of
      // its own. `invalidate` and `reset` reach the cache, which the defaults
      // do not.
      "user.recommendations.me": {
        invalidate: (queryClient: QueryClient) =>
          queryClient.invalidateQueries({
            queryKey: ["user.admin.getAllUsers"],
          }),
        reset: (queryClient: QueryClient) =>
          queryClient.resetQueries({ queryKey: ["user.admin.getAllUsers"] }),
      },
    },
    { realTimeQueryOptions: { refetchInterval: 1234 } },
  ),
);

const withClient = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider
    client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
  >
    {children}
  </QueryClientProvider>
);

beforeEach(() => {
  resetTrpcSpies();
});

describe("nested-path expansion", () => {
  it("places each dotted path at its own depth, with useUtils on the root", () => {
    expect(typeof trpc.user.admin.getAllUsers.useQuery).toBe("function");
    expect(typeof trpc.user.admin.getReports.useInfiniteQuery).toBe("function");
    expect(typeof trpc.user.me.useQuery).toBe("function");
    expect(typeof trpc.user.requests.create.useMutation).toBe("function");
    expect(typeof trpc.useUtils).toBe("function");
    expect(typeof useTRPC).toBe("function");

    // A path declares only the hooks its stub asked for. A component calling
    // the wrong one should fail loudly rather than get an inert stand-in.
    expect(trpc.user.me.useMutation).toBeUndefined();
  });

  it("passes through the module's other named exports", () => {
    expect(realTimeQueryOptions).toEqual({ refetchInterval: 1234 });
  });
});

describe("useQuery", () => {
  it("runs through the real client: pending, then the stub's value", async () => {
    const { result } = renderHook(
      () => trpc.user.admin.getAllUsers.useQuery({ page: 1 }),
      { wrapper: withClient },
    );

    expect(result.current.isLoading).toBe(true);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual(["row", { page: 1 }]);

    // The stub sees the tRPC input, and React Query's own context beside it.
    expect(trpcSpies("user.admin.getAllUsers").queryFn).toHaveBeenCalledTimes(
      1,
    );
    expect(trpcSpies("user.admin.getAllUsers").queryFn).toHaveBeenCalledWith(
      { page: 1 },
      expect.objectContaining({
        queryKey: ["user.admin.getAllUsers", { page: 1 }],
      }),
    );
  });

  /**
   * That `options` is spread **at all**.
   *
   * This and the disabled-query case below are the two that fail if the spread
   * is deleted from `trpcHarness.ts` - measured, by deleting it. Spreading is
   * what carries a caller's `enabled` to the client, so a fix that worked out
   * a gate but forgot to pass it cannot look correct here.
   *
   * Spreading *last* is a narrower claim and is pinned separately below,
   * because `enabled` does not collide with anything the harness sets: with
   * the spread moved first, every assertion in this file still passed. The
   * ordering only decides the three keys the harness supplies itself.
   */
  it("carries an option the caller passes through to the client", async () => {
    const { result } = renderHook(
      () =>
        trpc.user.admin.getAllUsers.useQuery(undefined, {
          select: (data: unknown[]) => data.length,
        }),
      { wrapper: withClient },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toBe(2);
  });
});

/**
 * The measurement the whole design rests on, taken through the harness.
 *
 * A hand-written `{ isLoading: false, data: undefined }` is indistinguishable
 * from a query that has *finished*, which is the trap `HELD_QUERY_STATE`
 * exists for. Only a real client reports the three flags below, so a suite on
 * this harness can tell "held" from "ready" and one on a plain object cannot.
 */
describe("a disabled query, which is what a plain-object fake cannot express", () => {
  it("reports isLoading false with isPending true and isFetching false", () => {
    const { result } = renderHook(
      () => trpc.user.me.useQuery(undefined, { enabled: false }),
      { wrapper: withClient },
    );

    expect(result.current.isLoading).toBe(false);
    expect(result.current.isPending).toBe(true);
    expect(result.current.isFetching).toBe(false);
    expect(trpcSpies("user.me").queryFn).not.toHaveBeenCalled();
  });

  /**
   * The control. Without it the assertion above would hold just as well in a
   * harness where no query ever ran, and `isLoading: false` would mean nothing.
   */
  it("control: the same query enabled is loading, then ready, and fetched", async () => {
    const { result } = renderHook(
      () => trpc.user.me.useQuery(undefined, { enabled: true }),
      { wrapper: withClient },
    );

    expect(result.current.isLoading).toBe(true);
    expect(result.current.isPending).toBe(true);
    expect(result.current.isFetching).toBe(true);

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual({ id: "user-1" });
    expect(trpcSpies("user.me").queryFn).toHaveBeenCalledTimes(1);
  });
});

describe("useInfiniteQuery", () => {
  /**
   * `direction` is the key a `.strict()` tRPC input rejects on page one while
   * both a caller test and a plain-object component test pass. It only appears
   * because the fetch goes through the real client, so this is the assertion
   * that keeps the harness able to catch a `.strict()` input rejecting
   * `direction` in production when no literal-returning mock ever sent one.
   */
  it("reaches the stub with React Query's own pageParam and direction", async () => {
    const { result } = renderHook(
      () =>
        trpc.user.admin.getReports.useInfiniteQuery(
          { limit: 10 },
          { getNextPageParam: () => undefined },
        ),
      { wrapper: withClient },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data.pages).toEqual([
      { reports: [{ limit: 10 }, undefined], nextCursor: undefined },
    ]);

    const [, context] = trpcSpies("user.admin.getReports").queryFn.mock
      .calls[0];
    expect(context).toHaveProperty("direction");
    expect(context).toHaveProperty("pageParam");
  });

  /**
   * The spread-last assertion with teeth.
   *
   * `initialPageParam` is one of only three keys the harness sets itself, so
   * it is one of the few places where the *order* of the spread is observable
   * at all. Moving `...options` above it in `trpcHarness.ts` makes the
   * harness's own `undefined` win and fails this test - which is what the
   * `enabled` case could not do.
   */
  it("lets the caller's initialPageParam beat the harness default", async () => {
    const { result } = renderHook(
      () =>
        trpc.user.admin.getReports.useInfiniteQuery(
          { limit: 10 },
          {
            initialPageParam: "cursor-0",
            getNextPageParam: () => undefined,
          },
        ),
      { wrapper: withClient },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const [, context] = trpcSpies("user.admin.getReports").queryFn.mock
      .calls[0];
    expect(context.pageParam).toBe("cursor-0");
  });
});

describe("useMutation", () => {
  it("fires onSuccess on the real timeline, with the stub's result", async () => {
    const onSuccess = jest.fn();
    const { result } = renderHook(
      () => trpc.user.requests.create.useMutation({ onSuccess }),
      { wrapper: withClient },
    );

    await act(async () => {
      result.current.mutate({ toUser: "user-2" });
    });

    expect(trpcSpies("user.requests.create").mutationFn).toHaveBeenCalledWith({
      toUser: "user-2",
    });
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onSuccess.mock.calls[0][0]).toEqual({
      created: { toUser: "user-2" },
    });
  });
});

describe("useUtils", () => {
  it("mirrors the spec's paths as invalidate, refetch, reset, cancel and fetch spies", async () => {
    const { result } = renderHook(() => trpc.useUtils(), {
      wrapper: withClient,
    });

    await act(async () => {
      await result.current.user.admin.getAllUsers.invalidate();
      await result.current.user.me.refetch();
    });

    expect(
      trpcSpies("user.admin.getAllUsers").invalidate,
    ).toHaveBeenCalledTimes(1);
    expect(trpcSpies("user.me").refetch).toHaveBeenCalledTimes(1);
    expect(typeof result.current.user.me.reset).toBe("function");
    expect(typeof result.current.user.me.cancel).toBe("function");
    expect(typeof result.current.user.me.fetch).toBe("function");
  });

  /**
   * `fetch` is the one util wired to the live client rather than to a
   * recording stub, because the callers that reach for it do so *to defeat*
   * the cache - `useUploadFile` signs a credential that way. A stub resolving
   * a literal would report success without establishing that anything was
   * fetched, so this asserts against the `queryFn` count instead.
   */
  it("runs fetch against the live client, sharing the path's queryFn", async () => {
    const { result } = renderHook(() => trpc.useUtils(), {
      wrapper: withClient,
    });

    await act(async () => {
      await result.current.user.me.fetch(undefined, { staleTime: 0 });
      await result.current.user.me.fetch(undefined, { staleTime: 0 });
    });

    expect(trpcSpies("user.me").fetch).toHaveBeenCalledTimes(2);
    // Both went to the stub rather than the second being served from the
    // entry the first one wrote - which is the whole reason a caller fetches
    // imperatively instead of mounting a query.
    expect(trpcSpies("user.me").queryFn).toHaveBeenCalledTimes(2);
  });

  it("control: fetch serves from cache while the entry is fresh", async () => {
    const { result } = renderHook(() => trpc.useUtils(), {
      wrapper: withClient,
    });

    await act(async () => {
      await result.current.user.me.fetch(undefined, { staleTime: 60_000 });
      await result.current.user.me.fetch(undefined, { staleTime: 60_000 });
    });

    // The pair above would pass vacuously if `fetch` never reached the client
    // at all. It does: told the entry is still fresh, it reuses it.
    expect(trpcSpies("user.me").queryFn).toHaveBeenCalledTimes(1);
  });

  /**
   * The default `invalidate` records and resolves - it does not reach the
   * cache - which keeps an unrelated query from refetching mid-assertion. A
   * suite that needs the real thing declares it and is handed the live
   * client.
   */
  it("runs a declared invalidate against the live client, and refetches", async () => {
    const { result } = renderHook(
      () => ({
        users: trpc.user.admin.getAllUsers.useQuery(undefined),
        utils: trpc.useUtils(),
      }),
      { wrapper: withClient },
    );

    await waitFor(() => expect(result.current.users.isSuccess).toBe(true));
    expect(trpcSpies("user.admin.getAllUsers").queryFn).toHaveBeenCalledTimes(
      1,
    );

    await act(async () => {
      await result.current.utils.user.recommendations.me.invalidate();
    });

    expect(
      trpcSpies("user.recommendations.me").invalidate,
    ).toHaveBeenCalledTimes(1);
    // Reached the cache, unlike the default: the query ran a second time.
    await waitFor(() =>
      expect(trpcSpies("user.admin.getAllUsers").queryFn).toHaveBeenCalledTimes(
        2,
      ),
    );
  });

  it("runs a declared reset against the live client, clearing the entry", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { result } = renderHook(() => trpc.useUtils(), {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    client.setQueryData(["user.admin.getAllUsers", undefined], ["cached"]);

    await act(async () => {
      await result.current.user.recommendations.me.reset();
    });

    expect(trpcSpies("user.recommendations.me").reset).toHaveBeenCalledTimes(1);
    // Inactive, so reset clears it rather than refetching it.
    expect(
      client.getQueryData(["user.admin.getAllUsers", undefined]),
    ).toBeUndefined();
  });

  it("control: the default invalidate does not reach the cache", async () => {
    const { result } = renderHook(
      () => ({
        me: trpc.user.me.useQuery(undefined),
        utils: trpc.useUtils(),
      }),
      { wrapper: withClient },
    );

    await waitFor(() => expect(result.current.me.isSuccess).toBe(true));

    await act(async () => {
      await result.current.utils.user.me.invalidate();
    });

    expect(trpcSpies("user.me").queryFn).toHaveBeenCalledTimes(1);
  });
});

describe("the inert shapes, for a procedure the suite is not about", () => {
  it("inertQuery returns a literal result and never fetches", () => {
    const { result } = renderHook(() => trpc.mapbox.search.useQuery("boston"), {
      wrapper: withClient,
    });

    expect(result.current).toEqual({ data: undefined, error: null });
    expect(trpcSpies("mapbox.search").queryFn).not.toHaveBeenCalled();
  });

  it("inertMutation exposes stable spies in a fresh object each render", () => {
    const { result, rerender } = renderHook(
      () => trpc.user.emails.sendRequestNotification.useMutation(),
      { wrapper: withClient },
    );

    const first = result.current;
    expect(first.isPending).toBe(false);

    act(() => {
      first.mutate({ to: "user-2" });
    });
    expect(
      trpcSpies("user.emails.sendRequestNotification").mutate,
    ).toHaveBeenCalledWith({ to: "user-2" });

    rerender();
    // A new object every render, as React Query itself returns - so a
    // component depending on its identity is not accidentally stabilised here.
    expect(result.current).not.toBe(first);
    expect(result.current.mutate).toBe(first.mutate);
  });
});

describe("trpcSpies and resetTrpcSpies", () => {
  /**
   * A typo must not read as "never called". Handing back fresh spies for an
   * unknown path would make every count assertion pass vacuously at zero,
   * which is the failure mode this guards.
   */
  it("throws on a path the spec never declared, naming the ones it did", () => {
    expect(() => trpcSpies("user.admin.getAllUser")).toThrow(
      /not in the mock spec/,
    );
    expect(() => trpcSpies("user.admin.getAllUser")).toThrow(
      /user\.admin\.getAllUsers/,
    );
  });

  it("clears call counts while keeping each stub's implementation", async () => {
    const first = renderHook(() => trpc.user.me.useQuery(undefined), {
      wrapper: withClient,
    });
    await waitFor(() => expect(first.result.current.isSuccess).toBe(true));
    expect(trpcSpies("user.me").queryFn).toHaveBeenCalledTimes(1);

    resetTrpcSpies();
    expect(trpcSpies("user.me").queryFn).not.toHaveBeenCalled();

    // `mockClear`, not `mockReset`: the stub still answers after a reset, so a
    // `beforeEach` does not silently turn every query's data into undefined.
    const second = renderHook(() => trpc.user.me.useQuery(undefined), {
      wrapper: withClient,
    });
    await waitFor(() => expect(second.result.current.isSuccess).toBe(true));
    expect(second.result.current.data).toEqual({ id: "user-1" });
  });
});

/**
 * Everything from here down is the `@trpc/tanstack-react-query` shape that
 * SCRUM-850 moves call sites to: `useTRPC()` hands out options, and TanStack's
 * own hooks run them.
 */

const newClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });

/**
 * One client for the whole render, unlike `withClient` above, which builds a
 * fresh one each time its wrapper renders. The cases below rerender and
 * invalidate, and both need the cache to outlive a render.
 */
const withFixedClient = (client: QueryClient) => {
  const Wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return Wrapper;
};

/**
 * The proxy the app itself mounts, through the real `utils/trpc` and its real
 * `TRPCProvider`, for the harness's keys to be checked against. The tRPC
 * client is built but never reached: keys and filters are pure.
 */
const realOptionsProxy = () => {
  const actual = jest.requireActual("../utils/trpc");
  const client = newClient();
  const { result } = renderHook(() => actual.useTRPC(), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>
        <actual.TRPCProvider
          queryClient={client}
          trpcClient={actual.makeTRPCClient()}
        >
          {children}
        </actual.TRPCProvider>
      </QueryClientProvider>
    ),
  });
  return result.current;
};

const harnessOptionsProxy = () =>
  renderHook(() => useTRPC(), { wrapper: withFixedClient(newClient()) }).result
    .current;

describe("useTRPC keys, against the integration the app mounts", () => {
  /**
   * The acceptance criterion for the shape as a whole. The harness takes its
   * keys from the real options proxy rather than building them, so what this
   * guards is drift *between* that proxy and the one the app configures -
   * a `keyPrefix` added to `createTRPCContext`, say, would change every real
   * key and none of the harness's.
   */
  it("builds the same query key for the same path and input", () => {
    const real = realOptionsProxy();
    const harness = harnessOptionsProxy();
    const input = { page: 1 };

    expect(harness.user.admin.getAllUsers.queryOptions(input).queryKey).toEqual(
      real.user.admin.getAllUsers.queryOptions(input).queryKey,
    );
    expect(harness.user.admin.getAllUsers.queryKey(input)).toEqual(
      real.user.admin.getAllUsers.queryKey(input),
    );
    expect(
      harness.user.admin.getAllUsers.queryFilter(input, { exact: true }),
    ).toEqual(real.user.admin.getAllUsers.queryFilter(input, { exact: true }));

    // Pinned literally as well, so a reader sees the shape and so the pair
    // above cannot pass by both sides going wrong the same way.
    expect(harness.user.admin.getAllUsers.queryKey(input)).toEqual([
      ["user", "admin", "getAllUsers"],
      { input: { page: 1 }, type: "query" },
    ]);
  });

  /**
   * The infinite key drops `cursor` and `direction` from the input, so pages
   * share one entry. An input carrying a `cursor` is the case that shows it.
   */
  it("builds the same infinite query key, with cursor stripped", () => {
    const real = realOptionsProxy();
    const harness = harnessOptionsProxy();
    const input = { limit: 10, cursor: "c-1" };
    const opts = { getNextPageParam: () => undefined };

    const harnessOptions = harness.user.admin.getReports.infiniteQueryOptions(
      input,
      opts,
    );
    const realOptions = real.user.admin.getReports.infiniteQueryOptions(
      input,
      opts,
    );

    expect(harnessOptions.queryKey).toEqual(realOptions.queryKey);
    expect(harnessOptions.queryKey).toEqual([
      ["user", "admin", "getReports"],
      { input: { limit: 10 }, type: "infinite" },
    ]);
    expect(harnessOptions.initialPageParam).toBe(realOptions.initialPageParam);
    expect(harness.user.admin.getReports.infiniteQueryKey(input)).toEqual(
      real.user.admin.getReports.infiniteQueryKey(input),
    );
  });

  it("builds the same path key, path filter, mutation key and trpc.path", () => {
    const real = realOptionsProxy();
    const harness = harnessOptionsProxy();

    expect(harness.user.admin.pathKey()).toEqual(real.user.admin.pathKey());
    expect(harness.user.admin.pathFilter({ type: "active" })).toEqual(
      real.user.admin.pathFilter({ type: "active" }),
    );
    expect(harness.user.requests.create.mutationOptions().mutationKey).toEqual(
      real.user.requests.create.mutationOptions().mutationKey,
    );
    expect(harness.user.me.queryOptions().trpc).toEqual(
      real.user.me.queryOptions().trpc,
    );
  });

  /**
   * A filter or key can name any router or procedure in production, declared
   * or not - `trpc.user.pathFilter()` invalidates everything under `user`. Only
   * the option builders need a stub behind them.
   */
  it("serves keys and filters on a path the spec never declared", () => {
    const harness = harnessOptionsProxy();

    expect(harness.user.pathKey()).toEqual([["user"]]);
    expect(harness.user.undeclared.queryKey()).toEqual([
      ["user", "undeclared"],
      { type: "query" },
    ]);
  });
});

describe("useTRPC queryOptions", () => {
  it("runs through the real client: pending, then the stub's value", async () => {
    const { result } = renderHook(
      () =>
        useQuery(useTRPC().user.admin.getAllUsers.queryOptions({ page: 1 })),
      { wrapper: withFixedClient(newClient()) },
    );

    expect(result.current.isLoading).toBe(true);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual(["row", { page: 1 }]);

    // The same spy the classic hook feeds, called the same way: the tRPC
    // input, then React Query's context - which now carries the real key.
    const spy = trpcSpies("user.admin.getAllUsers").queryFn;
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      { page: 1 },
      expect.objectContaining({
        queryKey: [
          ["user", "admin", "getAllUsers"],
          { input: { page: 1 }, type: "query" },
        ],
      }),
    );
  });

  /**
   * The gate a migrated call site writes: options from tRPC, `enabled` from
   * the component, spread together into TanStack's `useQuery`. The disabled
   * state is the measurement the harness exists for.
   */
  it("holds a query gated by enabled: false, and runs it ungated", async () => {
    const held = renderHook(
      () => useQuery({ ...useTRPC().user.me.queryOptions(), enabled: false }),
      { wrapper: withFixedClient(newClient()) },
    );
    expect(held.result.current.isLoading).toBe(false);
    expect(held.result.current.isPending).toBe(true);
    expect(trpcSpies("user.me").queryFn).not.toHaveBeenCalled();

    const ready = renderHook(
      () => useQuery({ ...useTRPC().user.me.queryOptions(), enabled: true }),
      { wrapper: withFixedClient(newClient()) },
    );
    await waitFor(() => expect(ready.result.current.isSuccess).toBe(true));
    expect(ready.result.current.data).toEqual({ id: "user-1" });
    expect(trpcSpies("user.me").queryFn).toHaveBeenCalledTimes(1);
  });

  it("disables the query for skipToken input, as the real builder does", () => {
    const { result } = renderHook(
      () => useQuery(useTRPC().user.me.queryOptions(skipToken)),
      { wrapper: withFixedClient(newClient()) },
    );

    expect(result.current.isPending).toBe(true);
    expect(result.current.isFetching).toBe(false);
    expect(trpcSpies("user.me").queryFn).not.toHaveBeenCalled();
  });

  it("returns a proxy that is stable across renders of one client", () => {
    const { result, rerender } = renderHook(() => useTRPC(), {
      wrapper: withFixedClient(newClient()),
    });
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
  });
});

describe("useTRPC infiniteQueryOptions", () => {
  /**
   * The SCRUM-571 assertion, in the new shape. The stub is called exactly as
   * the classic hook calls it, so `direction` arrives in `context`; the real
   * client would fold it into the input instead, which is what a `.strict()`
   * input rejects.
   */
  it("reaches the stub with React Query's own pageParam and direction", async () => {
    const { result } = renderHook(
      () =>
        useInfiniteQuery(
          useTRPC().user.admin.getReports.infiniteQueryOptions(
            { limit: 10 },
            { getNextPageParam: () => undefined },
          ),
        ),
      { wrapper: withFixedClient(newClient()) },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.pages).toEqual([
      { reports: [{ limit: 10 }, undefined], nextCursor: undefined },
    ]);

    const [input, context] = trpcSpies("user.admin.getReports").queryFn.mock
      .calls[0];
    expect(input).toEqual({ limit: 10 });
    expect(context).toHaveProperty("direction", "forward");
    expect(context).toHaveProperty("pageParam");
  });

  /**
   * The real builder takes the first page from `initialCursor`, not from an
   * `initialPageParam` the caller passes - so this is the option a migrated
   * call site uses, and the harness must not substitute its own default.
   */
  it("starts from the caller's initialCursor", async () => {
    const { result } = renderHook(
      () =>
        useInfiniteQuery(
          useTRPC().user.admin.getReports.infiniteQueryOptions(
            { limit: 10 },
            { initialCursor: "cursor-0", getNextPageParam: () => undefined },
          ),
        ),
      { wrapper: withFixedClient(newClient()) },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const [, context] = trpcSpies("user.admin.getReports").queryFn.mock
      .calls[0];
    expect(context.pageParam).toBe("cursor-0");
  });
});

describe("useTRPC mutationOptions", () => {
  it("fires onSuccess on the real timeline, with the stub's result", async () => {
    const onSuccess = jest.fn();
    const { result } = renderHook(
      () =>
        useMutation<unknown, Error, unknown>(
          useTRPC().user.requests.create.mutationOptions({ onSuccess }),
        ),
      { wrapper: withFixedClient(newClient()) },
    );

    await act(async () => {
      await result.current.mutateAsync({ toUser: "user-2" });
    });

    expect(trpcSpies("user.requests.create").mutationFn).toHaveBeenCalledWith({
      toUser: "user-2",
    });
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onSuccess.mock.calls[0][0]).toEqual({
      created: { toUser: "user-2" },
    });
  });
});

/**
 * Invalidation in this shape goes through TanStack's `useQueryClient()`, which
 * the harness does not own - so unlike the classic `useUtils()` default, it is
 * real, and the assertion is a second run of the stub.
 */
describe("useTRPC invalidation through useQueryClient", () => {
  const mountUsers = (client: QueryClient, input: unknown) =>
    renderHook(
      () => {
        const t = useTRPC();
        return {
          t,
          queryClient: useQueryClient(),
          users: useQuery(t.user.admin.getAllUsers.queryOptions(input)),
        };
      },
      { wrapper: withFixedClient(client) },
    );

  const usersSpy = () => trpcSpies("user.admin.getAllUsers").queryFn;

  it("refetches the query a queryFilter names", async () => {
    const { result } = mountUsers(newClient(), { page: 1 });
    await waitFor(() => expect(result.current.users.isSuccess).toBe(true));
    expect(usersSpy()).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.queryClient.invalidateQueries(
        result.current.t.user.admin.getAllUsers.queryFilter({ page: 1 }),
      );
    });

    expect(usersSpy()).toHaveBeenCalledTimes(2);
  });

  it("refetches every query under a router a pathFilter names", async () => {
    const { result } = mountUsers(newClient(), { page: 1 });
    await waitFor(() => expect(result.current.users.isSuccess).toBe(true));

    await act(async () => {
      // `user.admin` is a router, not a declared procedure.
      await result.current.queryClient.invalidateQueries(
        result.current.t.user.admin.pathFilter(),
      );
    });

    expect(usersSpy()).toHaveBeenCalledTimes(2);
  });

  /**
   * The control for the two above: without it they would pass just as well if
   * every invalidation refetched everything.
   */
  it("control: a queryFilter for another input leaves the query alone", async () => {
    const { result } = mountUsers(newClient(), { page: 1 });
    await waitFor(() => expect(result.current.users.isSuccess).toBe(true));

    await act(async () => {
      await result.current.queryClient.invalidateQueries(
        result.current.t.user.admin.getAllUsers.queryFilter({ page: 2 }),
      );
    });

    expect(usersSpy()).toHaveBeenCalledTimes(1);
  });
});

describe("one spec, both shapes", () => {
  /**
   * The documented gap, pinned so it cannot change unnoticed. In the app both
   * integrations build the same key, so these two would share an entry and
   * fetch once; here the classic hook keys by `[path, input]` and they do
   * not. Part 8 of SCRUM-850 deletes the classic shape and this test with it.
   */
  it("runs one stub for both, in separate cache entries", async () => {
    const client = newClient();
    const { result } = renderHook(
      () => {
        const t = useTRPC();
        return {
          t,
          queryClient: useQueryClient(),
          classic: trpc.user.me.useQuery(undefined),
          migrated: useQuery(t.user.me.queryOptions()),
        };
      },
      { wrapper: withFixedClient(client) },
    );

    await waitFor(() => {
      expect(result.current.classic.isSuccess).toBe(true);
      expect(result.current.migrated.isSuccess).toBe(true);
    });
    expect(result.current.classic.data).toEqual({ id: "user-1" });
    expect(result.current.migrated.data).toEqual({ id: "user-1" });
    expect(trpcSpies("user.me").queryFn).toHaveBeenCalledTimes(2);

    await act(async () => {
      await result.current.queryClient.invalidateQueries(
        result.current.t.user.me.queryFilter(),
      );
    });

    // Only the migrated entry refetched.
    expect(trpcSpies("user.me").queryFn).toHaveBeenCalledTimes(3);
  });
});

describe("useTRPC on a path without the stub it needs", () => {
  it("throws on an undeclared path, naming the declared ones", () => {
    const harness = harnessOptionsProxy();
    expect(() => harness.user.undeclared.queryOptions()).toThrow(
      /does not declare.*user\.admin\.getAllUsers/,
    );
  });

  it("throws when the declared stub is the wrong kind", () => {
    const harness = harnessOptionsProxy();
    expect(() => harness.user.me.mutationOptions()).toThrow(
      /needs `mutation` on "user\.me"/,
    );
    expect(() => harness.user.me.infiniteQueryOptions({})).toThrow(
      /needs `infiniteQuery` on "user\.me"/,
    );
  });

  it("throws for the function form of inertQuery, which has no options form", () => {
    const harness = harnessOptionsProxy();
    expect(() => harness.mapbox.geocode.queryOptions("boston")).toThrow(
      /inertQuery as a function/,
    );
  });
});

describe("the inert shapes, through useTRPC", () => {
  it("inertQuery never fetches and reports no data", () => {
    const { result } = renderHook(
      () => useQuery(useTRPC().mapbox.search.queryOptions("boston")),
      { wrapper: withFixedClient(newClient()) },
    );

    expect(result.current.data).toBeUndefined();
    expect(result.current.isFetching).toBe(false);
    expect(trpcSpies("mapbox.search").queryFn).not.toHaveBeenCalled();
  });

  it("inertMutation records its variables and never settles", async () => {
    const onSuccess = jest.fn();
    const onError = jest.fn();
    const { result } = renderHook(
      () =>
        useMutation<unknown, Error, unknown>(
          useTRPC().user.emails.sendRequestNotification.mutationOptions({
            onSuccess,
            onError,
          }),
        ),
      { wrapper: withFixedClient(newClient()) },
    );

    act(() => {
      result.current.mutate({ to: "user-2" });
    });

    await waitFor(() =>
      expect(
        trpcSpies("user.emails.sendRequestNotification").mutate,
      ).toHaveBeenCalledWith({ to: "user-2" }),
    );
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});
