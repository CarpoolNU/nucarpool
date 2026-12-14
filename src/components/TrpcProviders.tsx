import { QueryClientProvider } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import {
  makeQueryClient,
  makeTRPCClient,
  trpc,
  TRPCProvider,
} from "../utils/trpc";

/**
 * Mounts both tRPC integrations on **one** `QueryClient` and **one** tRPC
 * client, which is what lets SCRUM-850 move call sites from the classic
 * `trpc.x.y.useQuery()` hooks to `useTRPC()` a feature at a time.
 *
 * Sharing is the whole point. tRPC builds the same query key in both
 * integrations, but a key only matches inside one cache: give each provider its
 * own `QueryClient` and an invalidation from a migrated component would never
 * reach the classic query showing the same data, so the screen would go stale
 * at exactly the seam the migration creates.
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
        <trpc.Provider client={trpcClient} queryClient={queryClient}>
          {children}
        </trpc.Provider>
      </TRPCProvider>
    </QueryClientProvider>
  );
}
