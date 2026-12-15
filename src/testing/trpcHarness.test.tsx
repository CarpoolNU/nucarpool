/**
 * What `buildTrpcMock` guarantees to the suites built on it.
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
import { useTRPC as realUseTRPC, realTimeQueryOptions } from "../utils/trpc";
import { trpcSpies, resetTrpcSpies } from "./trpcHarness";

/**
 * The paths below are invented, not the real router's, because what is under
 * test is the *expansion* rather than any particular procedure. Reading them
 * through `AppRouter`'s types would therefore check the wrong thing and reject
 * every one of them, so the decorated type is dropped here and only here.
 */
const useTRPC = realUseTRPC as unknown as () => any;

/**
 * Deliberately varied: two depths of nesting, every stub kind, and both inert
 * shapes.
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
      "user.emails.sendRequestNotification": { inertMutation: true },
    },
    { realTimeQueryOptions: { refetchInterval: 1234 } },
  ),
);

beforeEach(() => {
  resetTrpcSpies();
});

describe("the mocked module", () => {
  /**
   * The classic `trpc.x.y.useQuery()` proxy went with `@trpc/react-query` in
   * SCRUM-859. A harness that still served it would let a suite pass against
   * a shape the app no longer has.
   */
  it("exports useTRPC and no classic trpc proxy", () => {
    const mocked = jest.requireMock("../utils/trpc");

    expect(typeof mocked.useTRPC).toBe("function");
    expect(mocked).not.toHaveProperty("trpc");
  });

  it("passes through the module's other named exports", () => {
    expect(realTimeQueryOptions).toEqual({ refetchInterval: 1234 });
  });
});

const newClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });

/**
 * One client for the whole render, built outside the wrapper rather than in
 * it, so the cache outlives a rerender. The cases below rerender and
 * invalidate, and both need that.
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

    // The tRPC input, then React Query's context - which carries the real key.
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
   * The gate a call site writes: options from tRPC, `enabled` from the
   * component, spread together into TanStack's `useQuery`.
   *
   * This is the measurement the whole design rests on. A hand-written
   * `{ isLoading: false, data: undefined }` is indistinguishable from a query
   * that has *finished*, which is the trap `HELD_QUERY_STATE` exists for. Only
   * a real client reports the three flags below, so a suite on this harness can
   * tell "held" from "ready" and one on a plain object cannot.
   */
  it("holds a query gated by enabled: false", () => {
    const { result } = renderHook(
      () => useQuery({ ...useTRPC().user.me.queryOptions(), enabled: false }),
      { wrapper: withFixedClient(newClient()) },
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
      () => useQuery({ ...useTRPC().user.me.queryOptions(), enabled: true }),
      { wrapper: withFixedClient(newClient()) },
    );

    expect(result.current.isLoading).toBe(true);
    expect(result.current.isPending).toBe(true);
    expect(result.current.isFetching).toBe(true);

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual({ id: "user-1" });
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
   * The SCRUM-571 assertion. `direction` is the key a `.strict()` tRPC input
   * rejects on page one while a literal-returning mock passes, and it only
   * appears because the fetch goes through the real client. The stub sees it
   * in `context`; the real client would fold it into the input instead, which
   * is what a `.strict()` input rejects.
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
 * Invalidation goes through TanStack's `useQueryClient()`, which the harness
 * does not own - so it is real, and the assertion is a second run of the stub.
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
});

describe("the inert shapes, for a procedure the suite is not about", () => {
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
    const mountMe = () =>
      renderHook(() => useQuery(useTRPC().user.me.queryOptions()), {
        wrapper: withFixedClient(newClient()),
      });

    const first = mountMe();
    await waitFor(() => expect(first.result.current.isSuccess).toBe(true));
    expect(trpcSpies("user.me").queryFn).toHaveBeenCalledTimes(1);

    resetTrpcSpies();
    expect(trpcSpies("user.me").queryFn).not.toHaveBeenCalled();

    // `mockClear`, not `mockReset`: the stub still answers after a reset, so a
    // `beforeEach` does not silently turn every query's data into undefined.
    const second = mountMe();
    await waitFor(() => expect(second.result.current.isSuccess).toBe(true));
    expect(second.result.current.data).toEqual({ id: "user-1" });
  });
});
