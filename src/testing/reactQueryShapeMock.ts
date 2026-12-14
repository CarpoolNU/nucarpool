/**
 * A `jest.mock("@tanstack/react-query")` module that routes `useQuery`,
 * `useInfiniteQuery` and `useMutation` to a suite's own literal stand-ins,
 * picked out by the tRPC procedure path in the options' key.
 *
 * For a suite that mocked the **classic** proxy as a shape -
 * `trpc.user.groups.me.useQuery: jest.fn()`, configured per test with
 * `mockReturnValue` - and whose component has moved to `useTRPC()`. The
 * component now calls TanStack's own hooks with options from
 * `trpc.user.groups.me.queryOptions()`, and every such options object carries
 * its procedure path as the first element of `queryKey` or `mutationKey`.
 * Walking that path through the suite's shape reaches the same `jest.fn()` the
 * classic call reached, so the suite's setup and assertions carry across
 * unchanged:
 *
 *     jest.mock("../../utils/trpc", () => ({
 *       useTRPC: () => mockRecorder.trpc,
 *     }));
 *     jest.mock("@tanstack/react-query", () =>
 *       require("../../testing/reactQueryShapeMock").routeReactQueryToShape(
 *         () => mockedTrpc,
 *         () => mockRecorder.queryClient,
 *       ),
 *     );
 *
 * `useTRPC()` should hand back a real options proxy for the keys to be real,
 * which `recordInvalidations()` provides; its `queryClient` is then what
 * `useQueryClient()` returns, so the component's invalidations are recorded.
 *
 * Both arguments are getters, because a `jest.mock` factory runs while the
 * module under test is being imported - before the suite's own `const`s are
 * initialised. Reading them only when a hook is called is what makes that safe.
 *
 * **This keeps the fidelity the shape mock had, and no more.** A literal
 * `{ data, isLoading }` cannot reproduce React Query's state machine; a suite
 * whose claim depends on that belongs on `trpcHarness` instead. Everything
 * else in the module - `QueryClient`, `QueryClientProvider`, `skipToken` - is
 * the real one.
 */

import type { QueryClient } from "@tanstack/react-query";

type Shape = Record<string, any>;

/** `[["user", "groups", "me"], …]` → the node at `shape.user.groups.me`. */
const nodeFor = (
  shape: Shape,
  key: unknown,
  hook: string,
): Record<string, (options: unknown) => unknown> => {
  const path = Array.isArray(key) && Array.isArray(key[0]) ? key[0] : null;
  if (!path) {
    throw new Error(
      `reactQueryShapeMock: ${hook} was called with no tRPC key, so there is ` +
        `no procedure to route it to. Key: ${JSON.stringify(key)}`,
    );
  }
  const node = path.reduce<Shape | undefined>(
    (at, segment) => at?.[segment as string],
    shape,
  );
  if (!node || typeof node[hook] !== "function") {
    throw new Error(
      `reactQueryShapeMock: ${path.join(".")}.${hook} is not in the suite's ` +
        `mock shape.`,
    );
  }
  return node;
};

export const routeReactQueryToShape = (
  getShape: () => Shape,
  getQueryClient: () => QueryClient,
) => {
  const actual = jest.requireActual("@tanstack/react-query");
  return {
    ...actual,
    useQueryClient: () => getQueryClient(),
    useQuery: (options: { queryKey: unknown }) =>
      nodeFor(getShape(), options.queryKey, "useQuery").useQuery(options),
    useInfiniteQuery: (options: { queryKey: unknown }) =>
      nodeFor(
        getShape(),
        options.queryKey,
        "useInfiniteQuery",
      ).useInfiniteQuery(options),
    useMutation: (options: { mutationKey: unknown }) =>
      nodeFor(getShape(), options.mutationKey, "useMutation").useMutation(
        options,
      ),
  };
};
