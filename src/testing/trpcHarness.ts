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
 * **What it serves.** `useTRPC()`, the `@trpc/tanstack-react-query` options
 * proxy every call site uses, built on the real one with only the network
 * swapped out; see `buildUseTRPC` below for what follows from that, notably
 * that invalidation reaches the live cache.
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
  /** `queryOptions()`'s `queryFn`. The return value resolves as the query's data. */
  query?: (input: any, context: QueryFnContext) => unknown;
  /** `infiniteQueryOptions()`'s `queryFn`. Receives `pageParam` and `direction` in `context`. */
  infiniteQuery?: (input: any, context: QueryFnContext) => unknown;
  /** `mutationOptions()`'s `mutationFn`, so `onSuccess`/`onError` fire on React Query's timeline. */
  mutation?: (variables: any) => unknown;
  /**
   * For a procedure the component queries but the suite is not about: a
   * `skipToken` query that never fetches and reports `data: undefined`.
   */
  inertQuery?: boolean;
  /**
   * For a mutation the component wires up but the suite never settles: it
   * records its variables on `trpcSpies(path).mutate` and stays pending.
   */
  inertMutation?: boolean;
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
  /** The variables an `inertMutation` was fired with. */
  mutate: jest.Mock;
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

/**
 * Builds the module object `jest.mock("…/utils/trpc")` must return.
 *
 * `extraExports` covers the module's other named exports - such as
 * `realTimeQueryOptions`, which several components spread into a query's
 * options.
 */
export const buildTrpcMock = (
  spec: TrpcMockSpec,
  extraExports: Record<string, unknown> = {},
) => {
  // Required lazily, and by `requireActual`, for the same reason the caller's
  // `require` of this file is lazy: this runs inside a hoisted factory.
  const reactQuery = jest.requireActual("@tanstack/react-query");

  // Registered up front, so `trpcSpies` answers for every declared path
  // whether or not a component has reached it yet.
  for (const [path, stub] of Object.entries(spec)) {
    const spies = spiesFor(path);
    const run = stub.query ?? stub.infiniteQuery;
    if (run) {
      spies.queryFn.mockImplementation(
        (input: unknown, context: QueryFnContext) => run(input, context),
      );
    }
    if (stub.mutation) {
      const mutate = stub.mutation;
      spies.mutationFn.mockImplementation((variables: unknown) =>
        mutate(variables),
      );
    }
  }

  return { useTRPC: buildUseTRPC(spec, reactQuery), ...extraExports };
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
 * `useTRPC()`, the `@trpc/tanstack-react-query` shape.
 *
 * **Built on the real options proxy, with only the network swapped out.** The
 * object `queryOptions` / `infiniteQueryOptions` / `mutationOptions` return is
 * the one the real `createTRPCOptionsProxy` builds - its `queryKey`,
 * `initialPageParam`, `mutationKey`, `onSuccess` wrapper and `trpc.path` - with
 * `queryFn` or `mutationFn` replaced by one that calls the spec's stub through
 * `trpcSpies`. Keys and filters are therefore the real integration's by
 * construction rather than by imitation - tRPC's
 * `[["user", "me"], { input, type }]` - and `trpcHarness.test.tsx` checks them
 * against the provider the app mounts.
 *
 * **What follows from that:**
 *
 *  - **Invalidation is real.** A component invalidates through TanStack's own
 *    `useQueryClient()`, which this harness does not own, so
 *    `queryClient.invalidateQueries(trpc.x.queryFilter())` reaches the cache
 *    and refetches. Nothing records the call; assert on
 *    `trpcSpies(path).queryFn` counts, or spy on `queryClient`, instead.
 *  - **The caller cannot override `queryKey`, `queryFn` or `initialPageParam`**
 *    by passing them in `opts`, because the real builder spreads `opts` first,
 *    as production does.
 *
 * **What is deliberately not faithful.** A stub is called `(input, context)`.
 * For an infinite query that means the stub sees the caller's input untouched
 * and React Query's `pageParam` and `direction` in `context` - the real client
 * instead merges them into the input as `cursor` and `direction`, which is the
 * SCRUM-571 `.strict()` trap. Asserting `direction` is present in `context`
 * keeps the trap visible; `src/testing/infiniteQueryWire.ts` checks the wire
 * input itself.
 *
 * **The inert shapes map onto real React Query state**, since a component calls
 * TanStack's own `useQuery` and there is no hook to replace:
 *
 *  - `inertQuery: true` gives `queryFn: skipToken`. The query never fetches and
 *    reports `data: undefined`, as a held query does.
 *  - `inertMutation` gives a `mutationFn` that records its variables on
 *    `trpcSpies(path).mutate` and never settles, so neither `onSuccess` nor
 *    `onError` fires. `isPending` turns true once it fires.
 *
 * Both need a `QueryClientProvider`, as every use of this harness does.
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
