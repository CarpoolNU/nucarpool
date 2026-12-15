import { QueryClientProvider } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { makeQueryClient, makeTRPCClient, TRPCProvider } from "../utils/trpc";

/**
 * Mounts the app's one `QueryClient` and one tRPC client, and hands both to
 * `TRPCProvider`, so the `useTRPC()` options proxy is built on the same cache
 * TanStack's own `useQuery`, `useMutation` and `useQueryClient` read.
 *
 * That sharing is load-bearing even with a single integration. A component
 * invalidates through `useQueryClient()`, which is this `QueryClientProvider`'s
 * client, while the proxy reads mutation defaults from the client it was given.
 * Two clients would split those apart.
 *
 * This replaces `withTRPC` from `@trpc/next`, which created both clients itself
 * and kept them out of reach. What it did beyond that is deliberately not
 * carried over:
 *
 * - `HydrationBoundary`, which hydrated `pageProps.trpcState`. Nothing has ever
 *   produced that state, because no query runs on the server.
 * - a `getInitialProps` wrapper, which it only adds to an app or page that
 *   already defines one. `MyApp` does not, so automatic static optimisation is
 *   unaffected either way.
 *
 * `useState` initialisers, not module scope, so each mount gets its own pair -
 * the same lifetime `withTRPC` gave them. On the server that is one pair per
 * render, so no request can read another's cache.
 */
export function TrpcProviders({ children }: { children: ReactNode }) {
  const [queryClient] = useState(makeQueryClient);
  const [trpcClient] = useState(makeTRPCClient);

  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        {children}
      </TRPCProvider>
    </QueryClientProvider>
  );
}
