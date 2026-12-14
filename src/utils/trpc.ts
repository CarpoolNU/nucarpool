import {
  createTRPCClient,
  httpBatchLink,
  loggerLink,
  routerType,
} from "@trpc/client";
import { createTRPCReact } from "@trpc/react-query";
import { createTRPCContext } from "@trpc/tanstack-react-query";
import type { AppRouter } from "../server/router";
import superjson from "superjson";
import { TRPCError } from "@trpc/server";
import { getBaseUrl } from "./getBaseUrl";
import { QueryClient, type DefaultOptions } from "@tanstack/react-query";

/**
 * Codes that describe the request rather than a transient failure, so a retry
 * would produce the same answer. Kept as a named set so the retry rule reads as
 * a policy rather than a special case for `NOT_FOUND`.
 */
const NON_RETRYABLE_CODES: ReadonlySet<TRPCError["code"]> = new Set([
  "BAD_REQUEST",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "METHOD_NOT_SUPPORTED",
  "CONFLICT",
  "PRECONDITION_FAILED",
  "PAYLOAD_TOO_LARGE",
  "UNPROCESSABLE_CONTENT",
  // A spent budget. The retries land inside the same window the refusal came
  // from, so each is refused again and only delays the message that says so.
  // The first query that could be refused this way is a Community search
  // (SCRUM-809); until then only mutations could, and they do not retry.
  "TOO_MANY_REQUESTS",
]);

/**
 * The query defaults every `useQuery` in the app starts from.
 *
 * **Both `refetch` flags are off deliberately, and both are a cost decision
 * rather than a correctness one.** The expensive queries here are
 * `recommendations.me`, which runs the scoring pass over every candidate
 * carpool, and `mapbox.geoJsonUserList`, which is metered against the Mapbox
 * quota. Refetching those on every mount or every tab focus is a bandwidth and
 * quota bill paid mostly by mobile, the platform least able to pay it.
 *
 * **The flags are wrong for real-time data, though, which is why the opt-outs
 * below exist.** A phone backgrounds the page dozens of times a session - a
 * notification, a glance at the clock, a lock screen - and iOS Safari tears the
 * WebSocket down without firing an `offline` event on the way. `pusher-js`
 * reconnects when the tab resumes, but the events that fired while it was down
 * are gone, and with nothing refetching, the client's view of the conversation
 * stays permanently short of the server's.
 *
 * So the policy is **opt in per query**, and three opt in:
 *
 * - `user.messages.conversation` - the open thread. Pusher only ever *appends*,
 *   so a gap never heals on its own.
 * - `user.messages.getUnreadMessageCount` - the badge, and the half that never
 *   self-heals; see below.
 * - `user.requests.me` - the per-card unread dot and the message previews.
 *
 * Everything else takes the defaults, including the two expensive queries
 * above, on purpose.
 *
 * `refetchOnReconnect` is deliberately left unset, so it keeps its default of
 * `true`. That covers a genuine network drop, which fires an `offline`/`online`
 * pair. A suspended tab fires neither, which is exactly why the focus flag has
 * to carry that case separately.
 *
 * **Flipping either flag globally instead was considered and rejected**: it
 * would fix messaging by making every active query refetch on every focus,
 * including the two that cost real money. A future query that needs freshening
 * gets the opt-out at its own call site, next to a reason, rather than here.
 *
 * The badge additionally reconciles on the Pusher transport's own `connected`
 * event, because it is the one query with no other recovery path - `Header`
 * never unmounts while the user stays on `/`, so a single missed notification
 * would otherwise stay wrong for the rest of the session. See
 * [`useUnreadNotifications`](./messages/useUnreadNotifications.ts).
 *
 * Exported so the policy can be asserted against a real `QueryClient` rather
 * than read off this file - see `trpc.focusPolicy.test.tsx`.
 */
export const defaultQueryOptions = {
  retry: (failureCount: number, error: any) => {
    const trcpErrorCode = error?.data?.code as TRPCError["code"];

    // Retrying a request the server has already judged invalid only
    // delays the error state the user is waiting on - three times over,
    // before the UI is allowed to say anything went wrong.
    // Anything not listed here (a 500, a timeout, a dropped
    // connection) is still worth another go.
    if (trcpErrorCode !== undefined && NON_RETRYABLE_CODES.has(trcpErrorCode)) {
      return false;
    }
    if (failureCount < 3) {
      return true;
    }
    return false;
  },
  refetchOnMount: false,
  refetchOnWindowFocus: false,
} satisfies DefaultOptions["queries"];

/**
 * The opt-out, spread by the three real-time queries listed above.
 *
 * A shared constant rather than a literal repeated three times, so the policy
 * and the call sites cannot drift apart and so a test can exercise the same
 * object the app passes to React Query. Spread it *after* a query's own
 * options if that query means to override anything in it.
 *
 * `true` rather than `"always"` on purpose: `true` still respects `staleTime`,
 * and none of the three sets one, so both behave identically today. If one ever
 * takes a `staleTime`, `true` is the flag that will keep honouring it.
 */
export const realTimeQueryOptions = {
  refetchOnWindowFocus: true,
} satisfies DefaultOptions["queries"];

/**
 * The **classic** hooks: `trpc.x.y.useQuery()`, `.useMutation()`,
 * `.useInfiniteQuery()` and `trpc.useUtils()`. Every call site in the app uses
 * these today.
 *
 * Built on `@trpc/react-query`, which npm marks deprecated and tRPC 12 removes.
 * SCRUM-850 moves the call sites to {@link useTRPC} one area at a time, and the
 * last part of it deletes this export along with the package.
 *
 * This used to be `createTRPCNext` from `@trpc/next`, whose `withTRPC` built
 * its own tRPC client and `QueryClient` where nothing else could reach them.
 * `createTRPCReact` is the same proxy without that wrapper, so
 * [`TrpcProviders`](../components/TrpcProviders.tsx) can hand it the clients
 * {@link useTRPC} uses as well.
 */
export const trpc = createTRPCReact<AppRouter>();

/**
 * The **new** integration, from `@trpc/tanstack-react-query`: `useTRPC()`
 * returns an options proxy (`trpc.x.y.queryOptions(input)`,
 * `.mutationOptions()`, `.queryFilter()`) that is handed to TanStack's own
 * `useQuery` / `useMutation` / `useQueryClient`.
 *
 * Mounted beside the classic hooks on the **same** `QueryClient` and tRPC
 * client. tRPC builds identical query keys in both integrations, so an
 * invalidation through either one reaches queries cached by the other, and
 * call sites can move over a feature at a time without stale data at the
 * seam.
 */
export const { TRPCProvider, useTRPC, useTRPCClient } = createTRPCContext({
  router: routerType<AppRouter>(),
});

/**
 * The one tRPC client both integrations send through.
 *
 * Called once per app mount, from a `useState` initialiser in `TrpcProviders`,
 * which is when `withTRPC` used to call its `config()`. That keeps
 * `getBaseUrl()` evaluated at the same moment it always was.
 *
 * `transformer` is on the link rather than the client: tRPC v11 made
 * serialization a per-link concern. `superjson` is the transformer `initTRPC`
 * is created with on the server, which is what makes `Date` survive the wire in
 * both directions. (`createTRPCNext` also wanted it at its root, for the data it
 * dehydrated; nothing dehydrates now.)
 *
 * **No query runs on the server.** Nothing prefetches in `getServerSideProps`
 * or `getInitialProps`, and TanStack Query never fetches during a server render,
 * so every query renders client-only and `getBaseUrl` never takes its
 * server-side branch. That is what comments elsewhere in the repository mean by
 * "`trpc` is configured `ssr: false`": `createTRPCNext` had an `ssr` flag, and
 * it was off. **Adding server-side prefetching means the deployed server-side
 * origin starts being used for real** — check that `NEXTAUTH_URL` is set in
 * every deployed environment first, or requests fall back to localhost.
 */
export const makeTRPCClient = () =>
  createTRPCClient({
    router: routerType<AppRouter>(),
    links: [
      loggerLink({
        enabled: (opts) =>
          process.env.NODE_ENV === "development" ||
          (opts.direction === "down" && opts.result instanceof Error),
      }),
      httpBatchLink({
        url: `${getBaseUrl()}/api/trpc`,
        transformer: superjson,
      }),
    ],
  });

/**
 * The one `QueryClient` both integrations cache in, built from
 * {@link defaultQueryOptions} and nothing else. Mutations keep React Query's
 * own defaults, as they did under `withTRPC`.
 */
export const makeQueryClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: defaultQueryOptions,
    },
  });
