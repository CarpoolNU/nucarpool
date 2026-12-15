import type { QueryClient } from "@tanstack/react-query";
import type { useTRPC } from "../trpc";

/**
 * Everything a block or an unblock changes on the reader's screen.
 *
 * The server hides a blocked pair from each other in all of these, so after
 * either mutation each one has to be read again. One function rather than a
 * list beside each mutation, because separate copies of such a list drift out
 * of sync with each other, and `utils/trpc.ts` turns off refetch on mount and
 * on focus, so nothing else would refresh them.
 *
 * `messages.conversation` is invalidated with no input, so every cached thread
 * is refetched, and the one with the blocked person comes back FORBIDDEN.
 *
 * Every entry is a `pathFilter()`, which builds the bare `[path]` key the
 * classic `utils.x.invalidate()` built. `queryFilter()` would add
 * `type: "query"`, and `messages.conversation` is an *infinite* query, so
 * that filter would match no thread at all.
 */
export const invalidateBlockCaches = async (
  queryClient: QueryClient,
  trpc: ReturnType<typeof useTRPC>,
): Promise<void> => {
  await Promise.all([
    queryClient.invalidateQueries(trpc.user.blocks.me.pathFilter()),
    queryClient.invalidateQueries(trpc.user.recommendations.me.pathFilter()),
    queryClient.invalidateQueries(trpc.mapbox.geoJsonUserList.pathFilter()),
    queryClient.invalidateQueries(trpc.user.favorites.me.pathFilter()),
    queryClient.invalidateQueries(trpc.user.requests.me.pathFilter()),
    queryClient.invalidateQueries(
      trpc.user.messages.getUnreadMessageCount.pathFilter(),
    ),
    queryClient.invalidateQueries(trpc.user.messages.conversation.pathFilter()),
  ]);
};
