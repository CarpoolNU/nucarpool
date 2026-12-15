import { QueryClient, type InfiniteData } from "@tanstack/react-query";
import {
  createTRPCClient,
  localLink,
  routerType,
  type TRPCLink,
} from "@trpc/client";
import {
  createTRPCOptionsProxy,
  type TRPCOptionsProxy,
} from "@trpc/tanstack-react-query";
import type { AnyTRPCRouter, inferRouterContext } from "@trpc/server";
import superjson from "superjson";

/**
 * Fetches pages of an infinite query through the real
 * `@trpc/tanstack-react-query` integration and the real router, and returns
 * the input the client sent for each page.
 *
 * **Why the input has to come from the integration rather than from the test**
 * (SCRUM-571, SCRUM-857). An infinite query does not send the input its
 * component wrote. The integration merges React Query's `pageParam` in as
 * `cursor` and always adds `direction`, page one included, and nothing between
 * there and the resolver strips either. Under a `.strict()` schema an
 * undeclared key is a BAD_REQUEST on every request. A router test with a
 * hand-written input never sees that, because no person writes `direction`,
 * and a component test never sees it either, because the harness replaces the
 * `queryFn` that builds it. So this runs the integration's own `queryFn` end
 * to end, with only HTTP swapped for `localLink`.
 *
 * Each input is passed through `superjson` on its way to the router, as
 * `httpBatchLink` and the API handler would, so the router parses what a
 * browser's request would carry rather than the in-memory object.
 *
 * `build` receives the options proxy and returns the options to fetch with.
 * Write it as the component writes its call, so the input and
 * `getNextPageParam` are the component's own.
 *
 * A page that fails, a BAD_REQUEST from the schema included, rejects the
 * returned promise. Retries are off, so one refusal fails at once.
 */
export const sendInfiniteQueryPages = async <TRouter extends AnyTRPCRouter>({
  router,
  ctx,
  build,
  pages,
}: {
  router: TRouter;
  ctx: inferRouterContext<TRouter>;
  build: (trpc: TRPCOptionsProxy<TRouter>) => object;
  pages: number;
}): Promise<{ sent: unknown[]; data: InfiniteData<unknown> }> => {
  const sent: unknown[] = [];

  const record: TRPCLink<TRouter> =
    () =>
    ({ op, next }) => {
      sent.push(op.input);
      return next({
        ...op,
        input: superjson.parse(superjson.stringify(op.input)),
      });
    };

  const client = createTRPCClient({
    router: routerType<TRouter>(),
    links: [
      record,
      localLink<TRouter>({
        router,
        createContext: async () => ctx,
        transformer: superjson,
      } as Parameters<typeof localLink<TRouter>>[0]),
    ],
  });

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const trpc = createTRPCOptionsProxy<TRouter>({
    client,
    queryClient,
  } as Parameters<typeof createTRPCOptionsProxy<TRouter>>[0]);

  const data = (await queryClient.infiniteQuery({
    ...(build(trpc) as Parameters<typeof queryClient.infiniteQuery>[0]),
    pages,
  })) as InfiniteData<unknown>;

  return { sent, data };
};
