/**
 * A stand-in for the `(queryClient, trpc)` pair a handler invalidates through,
 * that **records** which caches it invalidated, instead of declaring which
 * ones it is allowed to.
 *
 * The distinction is the whole point. The usual fake is a literal tree:
 *
 *     invalidateQueries: jest.fn(),
 *     trpc: { user: { me: { pathFilter: () => … } }, groups: { … } },
 *
 * which encodes the *current* set in the fixture. A handler that invalidates
 * one cache too few still passes, because nothing asserts the set; and a
 * handler that invalidates one more throws `Cannot read properties of
 * undefined` from inside `onSuccess` rather than failing an assertion that
 * names the missing cache. A missing invalidation can therefore go unnoticed
 * by a suite that otherwise covers the very handler carrying it.
 *
 * Here `trpc` is the **real** `@trpc/tanstack-react-query` options proxy, so
 * any path resolves and every filter it builds is the one the app builds; and
 * `queryClient` is a real `QueryClient` whose four cache-wide methods record
 * the filter they were handed instead of acting on it. The fixture states
 * nothing and the assertion states everything:
 *
 *     expect(recorder.calls).toEqual(["user.me.invalidate", …]);
 *
 * **What is recorded is the filter, not the call that built it.** A call is
 * written as the procedure path from the filter's query key, plus the method:
 * `invalidateQueries(trpc.user.me.pathFilter())` reads `user.me.invalidate`,
 * which is exactly what the classic `utils.user.me.invalidate()` recorded, so
 * the path lists the suites assert carried across unchanged. Anything narrower
 * than the bare path is spelled out after it - `queryFilter()` reads
 * `user.me.invalidate {"key":{"type":"query"}}`. That is deliberate: a
 * `queryFilter()` without input is *not* the classic no-input invalidation,
 * because its `type: "query"` stops it matching an infinite query, and
 * `user.messages.conversation` is one. Switching a `pathFilter` to a
 * `queryFilter` therefore reads as a change rather than silently matching -
 * as does switching an `invalidate` to a `refetch`, since `refetchQueries`
 * runs even for an inactive query and `invalidateQueries` does not.
 *
 * **It records, it does not act.** Every method resolves and reaches no cache,
 * which is what keeps an unrelated query from refetching mid-assertion. A test
 * whose claim is "the query refetched" needs a working `QueryClient` instead -
 * see `membershipDiscoveryRefetch.test.tsx`, built on `trpcHarness`.
 *
 * The client is otherwise real, so it can also be handed to a
 * `QueryClientProvider`: a component that calls `useQueryClient()` then
 * invalidates through the recorder without the suite mocking that hook.
 */

import type { QueryClient, QueryFilters } from "@tanstack/react-query";
// Type-only, so nothing is required at runtime. A value import would re-enter
// the consumer's own hoisted `jest.mock` of `utils/trpc`.
import type { useTRPC } from "../utils/trpc";
import type { AppRouter } from "../server/router";

type TRPC = ReturnType<typeof useTRPC>;

/** The `QueryClient` methods recorded, and the name each is recorded under. */
const RECORDED_METHODS = {
  invalidateQueries: "invalidate",
  refetchQueries: "refetch",
  cancelQueries: "cancel",
  resetQueries: "reset",
} as const;

/**
 * Stands in for the tRPC client inside the real options proxy. Only the
 * filter and key builders are meant to be reached, and they are pure; a
 * `queryFn` or `mutationFn` that ran would land here and say so, rather than
 * attempt a request.
 */
const unreachableClient = new Proxy(
  {},
  {
    get: () => {
      throw new Error(
        "invalidationRecorder: the tRPC client was reached. The recorder's " +
          "trpc proxy is for building filters; a query or mutation ran " +
          "through it.",
      );
    },
  },
);

/**
 * `user.me.invalidate` for the bare path; the rest of the filter after it as
 * JSON when there is any. See the file comment for why the two differ.
 */
const describeCall = (method: string, filters?: QueryFilters): string => {
  const { queryKey, ...rest } = filters ?? {};
  const [path, scope] = (queryKey ?? []) as unknown[];
  const name = Array.isArray(path) ? path.join(".") : "(every query)";
  const extra: Record<string, unknown> = { ...rest };
  if (scope !== undefined) extra.key = scope;
  return Object.keys(extra).length > 0
    ? `${name}.${method} ${JSON.stringify(extra)}`
    : `${name}.${method}`;
};

export type InvalidationRecorder = {
  /** Passes where `useQueryClient()` would. Records; reaches no cache. */
  queryClient: QueryClient;
  /** Passes where `useTRPC()` would. The real options proxy. */
  trpc: TRPC;
  /** Every call, in order, as `dotted.path.method`. Duplicates included. */
  calls: string[];
  /** The same, de-duplicated and sorted - for an assertion on the set alone. */
  paths: () => string[];
  reset: () => void;
};

export const recordInvalidations = (): InvalidationRecorder => {
  // Through `requireActual`, so a suite that mocks part of either package -
  // `useMutation`, typically - still gets the real client and proxy here.
  const { QueryClient: RealQueryClient } = jest.requireActual(
    "@tanstack/react-query",
  ) as typeof import("@tanstack/react-query");
  const { createTRPCOptionsProxy } = jest.requireActual(
    "@trpc/tanstack-react-query",
  ) as typeof import("@trpc/tanstack-react-query");

  const calls: string[] = [];
  const queryClient = new RealQueryClient();

  for (const [method, name] of Object.entries(RECORDED_METHODS)) {
    (queryClient as unknown as Record<string, unknown>)[method] = async (
      filters?: QueryFilters,
    ) => {
      calls.push(describeCall(name, filters));
    };
  }

  const trpc = createTRPCOptionsProxy<AppRouter>({
    client: unreachableClient as never,
    queryClient,
  }) as unknown as TRPC;

  return {
    queryClient,
    trpc,
    calls,
    paths: () => [...new Set(calls)].sort(),
    reset: () => {
      calls.length = 0;
    },
  };
};
