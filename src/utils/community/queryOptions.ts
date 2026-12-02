import type { DefaultOptions } from "@tanstack/react-query";

/**
 * The Community module's opt-out from the app's `refetchOnMount: false`.
 *
 * **Every Community list is written to from a page that is not the one showing
 * it.** A post is created in the composer, deleted, edited, voted on, saved and
 * replied to from its thread, and reported from wherever it appears - and the
 * feed, search, saved list, profile list and moderation queue that show those
 * rows are all unmounted when that happens. Coming back to one was being served
 * the cache as it stood when the reader left: a deleted post still listed, a
 * just-created one missing, the old title, vote count and saved state
 * (SCRUM-779).
 *
 * **Invalidating from the writes instead does not work, and the thread's
 * delete flow was the proof.** `invalidate()` defaults to
 * `refetchType: "active"`, so an unmounted query is only marked stale; and
 * React Query's `shouldFetchOn` tests `refetchOnMount` *before* staleness, so
 * with the global `false` the mark changes nothing when the page remounts
 * either. `AdminAuditLog` documents the same trap. `refetchType: "all"` at each
 * call site would work, but only at the call sites that remember it, and the
 * next write added to this module would not.
 *
 * So the policy lives on the reading side, where it covers every write -
 * including other members' posts and replies, which no invalidation on this
 * client could ever pick up.
 *
 * `"always"` rather than `true`: with no `staleTime` the two behave identically
 * today, but a `staleTime` added later for cost would, under `true`, quietly
 * reopen this defect for the writes that invalidate only `posts.byId`. If one
 * is ever wanted here, it is a decision about this whole module, not a flag
 * flip.
 *
 * Spread **last** in a query's options, so nothing at a call site can quietly
 * turn it back off. Kept out of `utils/trpc.ts` on purpose: suites mock that
 * module wholesale, and an export living there would vanish under the mock and
 * let the remount test pass against a page that no longer opts in.
 * Three Community reads are deliberately not opted in. `profiles.me` is
 * invalidated while it is on screen. `posts.categories` does not change in-app.
 * `profiles.byHandle` is a handle and a join month, and nothing a post write
 * does touches either.
 */
export const communityQueryOptions = {
  refetchOnMount: "always",
} satisfies DefaultOptions["queries"];
