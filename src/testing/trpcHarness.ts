/**
 * The shared fake of `src/utils/trpc`, built on a **real** React Query client.
 *
 * A literal result object cannot reproduce React Query's state machine, and so
 * cannot distinguish the cases that matter:
 *
 *  - A **disabled** query reports `isLoading: false`, which a hand-written
 *    `{ isLoading: false, data }` makes indistinguishable from *ready*. That
 *    trap is why `HELD_QUERY_STATE` exists in `src/utils/queryState.ts`.
 *  - `useInfiniteQuery` always sends a `direction` key, so a `.strict()` tRPC
 *    input rejects page one in production while a literal-returning mock of
 *    the same call passes.
 *
 * Delegating to `jest.requireActual("@tanstack/react-query")` avoids both
 * traps by running the real state machine against a stubbed `queryFn`, so a
 * suite reaches for this module rather than rebuilding that wiring inline.
 * `src/components/Admin/UserManagement.test.tsx` documents the same reasoning
 * in place.
 *
 * ---
 *
 * **`require` inside the factory is the only call form that works.**
 *
 *     jest.mock("../../utils/trpc", () =>
 *       require("../../testing/trpcHarness").buildTrpcMock({
 *         "user.admin.getAllUsers": { query: () => [] },
 *         "user.admin.updateUserPermission": { inertMutation: true },
 *       }),
 *     );
 *
 * `jest.mock` factories are hoisted above the file's imports, so a top-level
 * `import { buildTrpcMock }` fails with *"The module factory of `jest.mock()`
 * is not allowed to reference any out-of-scope variables"*. A `require`
 * evaluated when the factory runs does not.
 *
 * A stub **may** close over a `const` declared later in the test file, which
 * is how a suite varies behaviour between cases. The factory runs while the
 * component under test is being imported - before those `const`s initialise -
 * so the reference is only safe because a stub body is not called until
 * render. Reading such a variable in the spec object itself, rather than
 * inside a stub, hits the temporal dead zone.
 *
 * ---
 *
 * **What is deliberately *not* faithful.** `useUtils()` hands back spies that
 * record and do nothing. Real `invalidate` reaches the cache and refetches;
 * here it resolves, which keeps an unrelated query from refetching
 * mid-assertion. A suite that needs the real thing declares `invalidate` on
 * the stub and gets the live `QueryClient` handed to it. `refetch` and `reset`
 * work the same way.
 *
 * `fetch` is the exception: it is wired straight to the live client's
 * `fetchQuery`, because a caller using it is usually doing so *to defeat* the
 * cache, and a stub that resolved a literal could not tell whether it had.
 *
 * ---
 *
 * **Two shapes from one spec.** Everything above describes the classic proxy,
 * `trpc.x.y.useQuery()` and `trpc.useUtils()`. The same spec also yields
 * `useTRPC()`, the `@trpc/tanstack-react-query` shape SCRUM-850 moves call
 * sites to, so one mock serves a module whose components are half migrated.
 * The two differ in where invalidation lands and in their cache keys; see
 * `buildUseTRPC` below before relying on either.
 */

import type { QueryClient } from "@tanstack/react-query";

/**
 * The argument React Query hands a `queryFn`: `queryKey`, `signal`, and - for
 * an infinite query - `pageParam` and `direction`. Passed through to the stub
 * untouched so a test can assert on what the real client sends, which is the
 * point of `direction` reaching a `.strict()` input.
 */
export type QueryFnContext = {
  queryKey: readonly unknown[];
  signal?: AbortSignal;
  pageParam?: unknown;
  direction?: unknown;
  [key: string]: unknown;
};

export type ProcedureStub = {
  /** Real `useQuery`. The return value resolves as the query's data. */
  query?: (input: any, context: QueryFnContext) => unknown;
  /** Real `useInfiniteQuery`. Receives `pageParam` and `direction` in `context`. */
  infiniteQuery?: (input: any, context: QueryFnContext) => unknown;
  /** Real `useMutation`, so `onSuccess`/`onError` fire on React Query's timeline. */
  mutation?: (variables: any) => unknown;
  /**
   * A literal query result, for a procedure the component calls but the suite
   * is not about. No fetch, no state machine. Defaults to
   * `{ data: undefined, error: null }`.
   */
  inertQuery?: boolean | (() => unknown);
  /**
   * A literal mutation result - `{ mutate, mutateAsync, isPending: false }` -
   * for a mutation the component wires up but never fires under test.
   */
  inertMutation?: boolean;
  /** Replaces this path's `useUtils().…invalidate`, given the live client. */
  invalidate?: (queryClient: QueryClient) => unknown;
  /** Replaces this path's `useUtils().…refetch`, given the live client. */
  refetch?: (queryClient: QueryClient) => unknown;
  /** Replaces this path's `useUtils().…reset`, given the live client. */
  reset?: (queryClient: QueryClient) => unknown;
};

export type TrpcMockSpec = Record<string, ProcedureStub>;

/**
 * Every spy this module owns for one procedure path.
 *
 * `queryFn` and `mutationFn` count what React Query actually *ran*, not what
 * the component rendered - a render-time `jest.fn()` fires on a discarded
 * pass whether or not the query is disabled, and so cannot tell a gated query
 * from an ungated one. These fire from inside the client.
 */
export type ProcedureSpies = {
  queryFn: jest.Mock;
  mutationFn: jest.Mock;
  mutate: jest.Mock;
  mutateAsync: jest.Mock;
  invalidate: jest.Mock;
  refetch: jest.Mock;
  reset: jest.Mock;
  cancel: jest.Mock;
  /**
   * `useUtils().<path>.fetch`, as the `queryClient.fetchQuery` it compiles
   * down to - so it shares `queryFn` above with the same path's `useQuery`.
   * Counting `queryFn` is therefore the way to tell an imperative fetch that
   * went to the network from one served out of the cache, which is the whole
   * question for a caller holding a short-lived credential.
   */
  fetch: jest.Mock;
};

/**
 * Populated by `buildTrpcMock`, read by `trpcSpies`.
 *
 * Module-level state is safe here because Jest gives every suite its own
 * module registry, so two test files never share this map - and within one
 * suite the `require` in the `jest.mock` factory and a top-level `import` of
 * this file resolve to the same instance, which is what lets a test reach the
 * spies the factory created.
 */
const registry = new Map<string, ProcedureSpies>();

const newSpies = (): ProcedureSpies => ({
  queryFn: jest.fn(),
  mutationFn: jest.fn(),
  mutate: jest.fn(),
  mutateAsync: jest.fn(async () => undefined),
  invalidate: jest.fn(async () => undefined),
  refetch: jest.fn(async () => undefined),
  reset: jest.fn(async () => undefined),
  cancel: jest.fn(async () => undefined),
  fetch: jest.fn(async () => undefined),
});

const spiesFor = (path: string): ProcedureSpies => {
  const existing = registry.get(path);
  if (existing) return existing;
  const created = newSpies();
  registry.set(path, created);
  return created;
};

/**
 * The spies for one dotted procedure path.
 *
 * Throws on a path the spec did not declare, rather than handing back a fresh
 * set of never-called spies - an assertion against a typo would otherwise pass
 * vacuously at zero calls.
 */
export const trpcSpies = (path: string): ProcedureSpies => {
  const spies = registry.get(path);
  if (!spies) {
    const known = [...registry.keys()].sort().join(", ") || "(none)";
    throw new Error(
      `trpcSpies: "${path}" is not in the mock spec. Declared paths: ${known}`,
    );
  }
  return spies;
};

/** Clears call records on every registered spy. For `beforeEach`. */
export const resetTrpcSpies = (): void => {
  for (const spies of registry.values()) {
    for (const spy of Object.values(spies)) spy.mockClear();
  }
};

/** Writes `value` at a dotted path inside `root`, creating objects on the way. */
const assignAtPath = (
  root: Record<string, any>,
  path: string,
  value: unknown,
): void => {
  const segments = path.split(".");
  const leaf = segments.pop() as string;
  let node = root;
  for (const segment of segments) {
    if (node[segment] === undefined) node[segment] = {};
    node = node[segment];
  }
  node[leaf] = { ...(node[leaf] ?? {}), ...(value as object) };
};

/**
 * Builds the module object `jest.mock("…/utils/trpc")` must return.
 *
 * `extraExports` covers the module's other named exports - three suites need
 * `realTimeQueryOptions`, which their component spreads into a query's
 * options.
 */
export const buildTrpcMock = (
  spec: TrpcMockSpec,
  extraExports: Record<string, unknown> = {},
) => {
  // Required lazily, and by `requireActual`, for the same reason the caller's
  // `require` of this file is lazy: this runs inside a hoisted factory.
  const reactQuery = jest.requireActual("@tanstack/react-query");

  const trpc: Record<string, any> = {};

  for (const [path, stub] of Object.entries(spec)) {
    const spies = spiesFor(path);
    const hooks: Record<string, unknown> = {};

    if (stub.query) {
      const run = stub.query;
      spies.queryFn.mockImplementation(
        (input: unknown, context: QueryFnContext) => run(input, context),
      );
      hooks.useQuery = (input: unknown, options?: object) =>
        reactQuery.useQuery({
          queryKey: [path, input],
          queryFn: (context: QueryFnContext) => spies.queryFn(input, context),
          // Spread at all, and spread last. *That* it is spread is what
          // carries a caller's `enabled` to the client, so a fix computing a
          // gate but failing to pass it surfaces as a fetch that still
          // happens. *Last* is the narrower point and covers only the three
          // keys set above: a caller overriding `queryKey`, `queryFn` or
          // `initialPageParam` must win over this default, not lose to it.
          ...options,
        });
    }

    if (stub.infiniteQuery) {
      const run = stub.infiniteQuery;
      spies.queryFn.mockImplementation(
        (input: unknown, context: QueryFnContext) => run(input, context),
      );
      hooks.useInfiniteQuery = (input: unknown, options?: object) =>
        reactQuery.useInfiniteQuery({
          queryKey: [path, input],
          queryFn: (context: QueryFnContext) => spies.queryFn(input, context),
          initialPageParam: undefined,
          ...options,
        });
    }

    if (stub.mutation) {
      const run = stub.mutation;
      spies.mutationFn.mockImplementation((variables: unknown) =>
        run(variables),
      );
      hooks.useMutation = (options?: object) =>
        reactQuery.useMutation({
          mutationFn: (variables: unknown) => spies.mutationFn(variables),
          ...options,
        });
    }

    if (stub.inertQuery) {
      const result =
        typeof stub.inertQuery === "function"
          ? stub.inertQuery
          : () => ({ data: undefined, error: null });
      hooks.useQuery = () => result();
    }

    if (stub.inertMutation) {
      // A fresh object per call, with stable spies inside it - which is what
      // real React Query returns. The object identity changing every render is
      // load-bearing: a component that puts the whole result in a dependency
      // array is relying on something that is never stable in production.
      hooks.useMutation = () => ({
        mutate: spies.mutate,
        mutateAsync: spies.mutateAsync,
        isPending: false,
      });
    }

    assignAtPath(trpc, path, hooks);
  }

  /**
   * `trpc.useUtils()`, mirroring the spec's paths.
   *
   * `useQueryClient` is called unconditionally, as real `useUtils` does, so a
   * component reaching for utils outside a `QueryClientProvider` fails here
   * the way it would in the app rather than silently working.
   */
  const useUtils = () => {
    const queryClient = reactQuery.useQueryClient();
    const utils: Record<string, any> = {};

    for (const [path, stub] of Object.entries(spec)) {
      const spies = spiesFor(path);
      const { invalidate, refetch, reset } = stub;
      // Wrapped rather than replaced, so a suite supplying its own behaviour
      // still gets the call recorded on the same spy it would otherwise read.
      spies.invalidate.mockImplementation(
        invalidate ? () => invalidate(queryClient) : async () => undefined,
      );
      spies.refetch.mockImplementation(
        refetch ? () => refetch(queryClient) : async () => undefined,
      );
      spies.reset.mockImplementation(
        reset ? () => reset(queryClient) : async () => undefined,
      );
      // The real thing, unlike the three utils above: this goes to
      // the live `QueryClient` and runs the same `queryFn` the path's
      // `useQuery` runs, under the same key. A stub resolving a literal would
      // answer "did the caller ask for a URL" and not "did it get a fresh
      // one", and the second question is the only one worth asking of code
      // that fetches a credential imperatively.
      spies.fetch.mockImplementation((input: unknown, options?: object) =>
        queryClient.fetchQuery({
          queryKey: [path, input],
          queryFn: (context: QueryFnContext) => spies.queryFn(input, context),
          ...options,
        }),
      );
      assignAtPath(utils, path, {
        invalidate: spies.invalidate,
        refetch: spies.refetch,
        reset: spies.reset,
        cancel: spies.cancel,
        fetch: spies.fetch,
      });
    }

    return utils;
  };

  const useTRPC = buildUseTRPC(spec, reactQuery);

  return { trpc: { ...trpc, useUtils }, useTRPC, ...extraExports };
};

/**
 * The three builders the harness supplies itself. Everything else the options
 * proxy offers - `queryKey`, `queryFilter`, `infiniteQueryKey`,
 * `infiniteQueryFilter`, `pathKey`, `pathFilter`, `mutationKey` - is handed to
 * the real proxy untouched, because it is pure and the real one is by
 * definition right.
 */
const OPTIONS_BUILDERS = new Set([
  "queryOptions",
  "infiniteQueryOptions",
  "mutationOptions",
]);

/**
 * Stands in for the real tRPC client inside the real options proxy. The
 * harness replaces every `queryFn` and `mutationFn` the proxy builds, so the
 * client is never meant to be reached; if a change here ever lets one through,
 * this says so instead of attempting a request.
 */
const unreachableClient = new Proxy(
  {},
  {
    get: () => {
      throw new Error(
        "trpcHarness: the real tRPC client was reached. useTRPC() must replace " +
          "every queryFn and mutationFn it builds; one leaked through.",
      );
    },
  },
);

/**
 * A callable proxy that records the path it is walked along, as the real
 * `createTRPCRecursiveProxy` does: `trpc.user.me.queryKey(input)` reaches
 * `onCall(["user", "me", "queryKey"], [input])`. Any path is reachable, which
 * is what lets `trpc.user.pathFilter()` name a whole router.
 */
const recursiveProxy = (
  onCall: (segments: string[], args: unknown[]) => unknown,
  segments: string[] = [],
): unknown =>
  new Proxy(() => undefined, {
    get: (_target, key) => {
      // `then` too, as the real proxy does, so the tree never looks like a
      // promise to `await` or to a matcher checking for one.
      if (typeof key !== "string" || key === "then") return undefined;
      return recursiveProxy(onCall, [...segments, key]);
    },
    apply: (_target, _this, args) => onCall(segments, args),
  });

/**
 * `useTRPC()`, the `@trpc/tanstack-react-query` shape, from the same spec as
 * the classic proxy - so one mock serves a module whose components are half
 * migrated.
 *
 * **Built on the real options proxy, with only the network swapped out.** The
 * object `queryOptions` / `infiniteQueryOptions` / `mutationOptions` return is
 * the one the real `createTRPCOptionsProxy` builds - its `queryKey`,
 * `initialPageParam`, `mutationKey`, `onSuccess` wrapper and `trpc.path` - with
 * `queryFn` or `mutationFn` replaced by one that calls the spec's stub through
 * the same `trpcSpies` the classic hooks use. Keys and filters are therefore
 * the real integration's by construction rather than by imitation, and
 * `trpcHarness.test.tsx` checks them against the provider the app mounts.
 *
 * **What follows from that, and differs from the classic shape:**
 *
 *  - **Invalidation is real.** A migrated component invalidates through
 *    TanStack's own `useQueryClient()`, which this harness does not own, so
 *    `queryClient.invalidateQueries(trpc.x.queryFilter())` reaches the cache
 *    and refetches. There is no record-and-resolve default here, and the
 *    stub's `invalidate` / `refetch` / `reset` overrides apply to `useUtils()`
 *    only. Assert on `trpcSpies(path).queryFn` counts instead.
 *  - **The two shapes do not share cache entries under test, though they do in
 *    the app.** Classic hooks here cache under `[path, input]`, which several
 *    suites name literally in their `invalidate` overrides; this shape
 *    caches under tRPC's real `[["user", "me"], { input, type }]`. So an
 *    invalidation through one shape does not reach a query mounted through the
 *    other, which in production it would. Part 8 of SCRUM-850 removes the
 *    classic shape and the gap with it.
 *  - **The caller cannot override `queryKey`, `queryFn` or `initialPageParam`**
 *    by passing them in `opts`, because the real builder spreads `opts` first.
 *    The classic harness spreads them last; this one matches production.
 *
 * **What stays the same, deliberately.** A stub is called `(input, context)` in
 * both shapes, so one stub serves both. For an infinite query that means the
 * stub sees the caller's input untouched and React Query's `pageParam` and
 * `direction` in `context` - the real client instead merges them into the
 * input as `cursor` and `direction`, which is the SCRUM-571 `.strict()` trap.
 * Asserting `direction` is present in `context` keeps the trap visible.
 *
 * **The inert shapes map onto real React Query state**, since a migrated
 * component calls TanStack's own `useQuery` and there is no hook to replace:
 *
 *  - `inertQuery: true` gives `queryFn: skipToken`. The query never fetches and
 *    reports `data: undefined`, as a held query does. The function form of
 *    `inertQuery` returns a literal *result*, which has no options-object
 *    equivalent, so it throws.
 *  - `inertMutation` gives a `mutationFn` that records its variables on
 *    `trpcSpies(path).mutate` and never settles, so neither `onSuccess` nor
 *    `onError` fires - as with the classic literal, nothing follows from it.
 *    `isPending` does turn true once it fires, which the classic literal never
 *    reports.
 *
 * The returned proxy is stable for a given `QueryClient`, as the real one is
 * for a given provider, so a component that lists it in a dependency array is
 * not handed a new value every render.
 */
const buildUseTRPC = (spec: TrpcMockSpec, reactQuery: any) => {
  // Lazily and through `requireActual`, as `reactQuery` is: this runs inside
  // a hoisted `jest.mock` factory.
  const { createTRPCOptionsProxy } = jest.requireActual(
    "@trpc/tanstack-react-query",
  );
  const { skipToken } = reactQuery;

  const proxies = new WeakMap<QueryClient, unknown>();

  const stubFor = (path: string, method: string): ProcedureStub => {
    const stub = spec[path];
    if (!stub) {
      const known = Object.keys(spec).sort().join(", ") || "(none)";
      throw new Error(
        `trpcHarness: useTRPC().${path}.${method}() reached a path the mock ` +
          `spec does not declare. Declared paths: ${known}`,
      );
    }
    return stub;
  };

  const missing = (path: string, method: string, needs: string) =>
    new Error(
      `trpcHarness: useTRPC().${path}.${method}() needs \`${needs}\` on ` +
        `"${path}" in the mock spec, which declares ` +
        `${Object.keys(spec[path]).join(", ") || "nothing"}.`,
    );

  const build = (queryClient: QueryClient) => {
    const real = createTRPCOptionsProxy({
      client: unreachableClient,
      queryClient,
    });

    return recursiveProxy((segments, args) => {
      const procedure = segments.slice(0, -1);
      const method = segments[segments.length - 1];
      const realNode = procedure.reduce((node: any, key) => node[key], real);

      if (!OPTIONS_BUILDERS.has(method)) return realNode[method](...args);

      const path = procedure.join(".");
      const stub = stubFor(path, method);
      const spies = spiesFor(path);
      const built = realNode[method](...args);

      if (method === "mutationOptions") {
        if (stub.mutation) {
          return {
            ...built,
            mutationFn: (variables: unknown) => spies.mutationFn(variables),
          };
        }
        if (stub.inertMutation) {
          return {
            ...built,
            mutationFn: (variables: unknown) => {
              spies.mutate(variables);
              return new Promise(() => undefined);
            },
          };
        }
        throw missing(path, method, "mutation");
      }

      const [input] = args;
      const isInfinite = method === "infiniteQueryOptions";

      if (!isInfinite && stub.inertQuery) {
        if (typeof stub.inertQuery === "function") {
          throw new Error(
            `trpcHarness: "${path}" declares inertQuery as a function, which ` +
              "returns a literal hook result. useTRPC().queryOptions() builds " +
              "options for TanStack's own useQuery, so there is no hook result " +
              "to replace. Declare `inertQuery: true`, or a `query` stub.",
          );
        }
        return { ...built, queryFn: skipToken };
      }
      if (isInfinite ? !stub.infiniteQuery : !stub.query) {
        throw missing(path, method, isInfinite ? "infiniteQuery" : "query");
      }

      return {
        ...built,
        // The real builder answers `skipToken` input with a `skipToken`
        // queryFn, which is how TanStack disables a query; keep that.
        queryFn:
          built.queryFn === skipToken
            ? skipToken
            : (context: QueryFnContext) => spies.queryFn(input, context),
      };
    });
  };

  /**
   * `useQueryClient` throws outside a `QueryClientProvider`, as the real
   * `useTRPC` throws outside its `TRPCProvider` - so a component rendered
   * without one fails here as it would in the app.
   */
  return () => {
    const queryClient: QueryClient = reactQuery.useQueryClient();
    let proxy = proxies.get(queryClient);
    if (!proxy) {
      proxy = build(queryClient);
      proxies.set(queryClient, proxy);
    }
    return proxy;
  };
};
