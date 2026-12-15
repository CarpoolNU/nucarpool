/**
 * The one definition of what a block or an unblock makes stale.
 *
 * Three call sites share it - `BlockConfirmDialog`, `ReportDialog` (when
 * "Also block" went through) and `BlockedUsersSection` - and each suite
 * asserts that its component invalidates this set. Those prove the sites agree
 * with each other; this one proves what they agree *on*.
 *
 * The set is spelled out rather than imported from the module under test: an
 * expectation read off the code it checks asserts only that the code equals
 * itself.
 */

import { QueryClient } from "@tanstack/react-query";
import { recordInvalidations } from "../../testing/invalidationRecorder";
import { invalidateBlockCaches } from "./invalidateBlockCaches";

const BLOCK_CACHES = [
  "mapbox.geoJsonUserList.invalidate",
  "user.blocks.me.invalidate",
  "user.favorites.me.invalidate",
  "user.messages.conversation.invalidate",
  "user.messages.getUnreadMessageCount.invalidate",
  "user.recommendations.me.invalidate",
  "user.requests.me.invalidate",
];

describe("invalidateBlockCaches", () => {
  it("invalidates exactly the seven caches a block changes, each once", async () => {
    const recorder = recordInvalidations();

    await invalidateBlockCaches(recorder.queryClient, recorder.trpc);

    expect([...recorder.calls].sort()).toEqual(BLOCK_CACHES);
  });

  /*
   * Why every entry is a `pathFilter()` and not a `queryFilter()`, read off a
   * real client rather than off the recorder's spelling of it.
   *
   * `messages.conversation` is an infinite query, so a cached thread sits
   * under a key typed `"infinite"`. `pathFilter()` is the bare `[path]` the
   * classic `utils.x.invalidate()` built, and matches it. `queryFilter()`
   * would add `type: "query"` and match no thread at all - and the thread with
   * the blocked person is the one that has to come back FORBIDDEN.
   */
  it("reaches a cached conversation thread, which is an infinite query", async () => {
    const { trpc } = recordInvalidations();
    const client = new QueryClient();
    const threadKey = trpc.user.messages.conversation.infiniteQueryKey({
      requestId: "req-1",
    });
    client.setQueryData(threadKey, { pages: [], pageParams: [] });

    await invalidateBlockCaches(client, trpc);

    expect(client.getQueryState(threadKey)?.isInvalidated).toBe(true);
  });
});
