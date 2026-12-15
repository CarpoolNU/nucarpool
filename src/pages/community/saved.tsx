/**
 * The saved list.
 *
 * **Ordered by when you saved each post, not by when it was written.** That is
 * the whole difference between this page and the feed: it is a list of
 * decisions the reader made, so the newest decision is at the top and the
 * posts behind them may be any age.
 *
 * **A saved post that is no longer readable is simply absent**, with nothing
 * said about it. The service keeps the row — unblocking restores the entry —
 * and the three reasons a post stops being visible stay indistinguishable
 * here as everywhere else (spec §7.2). A page can therefore come back shorter
 * than the page size while more saves remain behind it, which is why the
 * footer follows the server's cursor rather than counting rows.
 *
 * **Guarded on the server**, like the feed. `communityPageGuard` makes the
 * reader a signed-in, onboarded NUCarpool user. Membership, meaning a claimed
 * handle, is Community's own rule, so it is still decided here.
 */
import Link from "next/link";
import { useEffect, useRef } from "react";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useTRPC } from "../../utils/trpc";
import {
  CommunityShell,
  EmptyState,
  ListFooter,
} from "../../components/community/shell";
import { listFooterState } from "../../components/community/listFooterState";
import { readableError } from "../../components/community/readableError";
import { drainWhileEmpty } from "../../components/community/drainPages";
import {
  HandleGate,
  MembershipLoadFailed,
} from "../../components/community/handleGate";
import { PostRow } from "../../components/community/postRow";
import PageTitle from "../../components/PageTitle";
import {
  SuspendedNotice,
  canWrite,
} from "../../components/community/suspendedNotice";
import { communityPageGuard } from "../../utils/community/pageGuard";
import { communityQueryOptions } from "../../utils/community/queryOptions";

export const getServerSideProps = communityPageGuard;

const Saved = () => {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  const me = useQuery(trpc.community.profiles.me.queryOptions());
  // A suspended member is refused by the member tier too (SCRUM-844).
  const isMember = canWrite(me.data);

  // Member-only, unlike every other read in this module: a saved list is not
  // something there is a version of for someone who has never saved anything.
  const saved = useInfiniteQuery(
    trpc.community.saved.list.infiniteQueryOptions(
      {},
      {
        enabled: isMember,
        // **`retry: false`, because the one error this can return is
        // FORBIDDEN** and retrying it three times changes nothing. The query
        // waits for membership, so a FORBIDDEN here means the server no
        // longer agrees with the `me` this page read, and a second attempt
        // gets the same answer.
        retry: false,
        getNextPageParam: (last) => last.nextCursor ?? undefined,
        ...communityQueryOptions,
      },
    ),
  );

  const pages = saved.data?.pages ?? [];
  const posts = pages.flatMap((page) => page.posts);

  // **A page of saves can yield no posts and still have saves behind it**, so
  // "no rows on screen" is not "nothing saved". Pull forward to the first page
  // that has something, rather than showing the empty state over a list the
  // cursor says is not finished.
  // **A failed page ends the drain rather than restarting it.** This effect
  // re-runs on every render the fetch itself causes, so without the error in
  // the condition a page that keeps failing is a page that keeps being asked
  // for — and the reader watches "Loading…" over it the whole time.
  const draining =
    posts.length === 0 && saved.hasNextPage && saved.error === null;
  const drainingRef = useRef(false);

  useEffect(() => {
    // The ref keeps the drain from restarting on every render the fetch
    // itself causes — `fetchNextPage` changes `saved`, which re-runs this.
    if (!draining || drainingRef.current) return;
    drainingRef.current = true;

    void drainWhileEmpty(
      { hasNextPage: saved.hasNextPage, itemCount: posts.length },
      async () => {
        const result = await saved.fetchNextPage();
        const rows = (result.data?.pages ?? []).flatMap((page) => page.posts);
        // A page that failed is the end of the drain: the cursor is still
        // there, so `hasNextPage` stays true and the loop would spend its
        // whole cap retrying the one request that just refused.
        return {
          hasNextPage: !result.isError && result.hasNextPage,
          itemCount: rows.length,
        };
      },
    ).finally(() => {
      drainingRef.current = false;
    });
  }, [draining, posts.length, saved]);

  // Only `null` is "no handle"; `undefined` is an answer not yet in, and a
  // failed one is not a reason to ask a member for a handle (SCRUM-810).
  if (me.data === undefined) {
    return (
      <CommunityShell>
        {me.isError ? (
          <MembershipLoadFailed me={me} />
        ) : (
          <p className="py-12 text-center text-sm text-gray-500">Loading…</p>
        )}
      </CommunityShell>
    );
  }

  if (me.data === null) {
    return (
      <CommunityShell>
        <h1 className="font-montserrat text-lg font-bold">Saved</h1>
        <p className="mt-1 text-sm text-gray-500">
          Saving a post keeps it here, so you can come back to it without
          scrolling for it.
        </p>
        <div className="mt-6">
          <HandleGate
            reason="save posts"
            onClaimed={() =>
              queryClient.invalidateQueries(
                trpc.community.saved.list.pathFilter(),
              )
            }
          />
        </div>
      </CommunityShell>
    );
  }

  // The saved list is a member-tier read, so it is refused to a suspended
  // member. The page says so instead of showing that refusal (SCRUM-844).
  if (me.data.suspended) {
    return (
      <CommunityShell>
        <h1 className="font-montserrat text-lg font-bold">Saved</h1>
        <SuspendedNotice member={me.data}>
          Your saved posts aren&apos;t available while it is. They are kept, and
          come back if a moderator lifts the suspension.
        </SuspendedNotice>
      </CommunityShell>
    );
  }

  // `isLoading` covers the drain, because a flash of "nothing saved yet" is
  // exactly the wrong thing to say to someone whose saves are one request away.
  const footer = listFooterState({
    isLoading: saved.isLoading || draining,
    isFetchingNextPage: saved.isFetchingNextPage,
    hasNextPage: saved.hasNextPage,
    itemCount: posts.length,
    pagesLoaded: pages.length,
    // The FORBIDDEN described above is reachable, and "Nothing saved yet" is
    // the worst of the three false empties: someone told their saves are gone
    // has no reason to retry and some reason to believe it (SCRUM-692).
    error: readableError(saved.error?.message),
  });

  return (
    // Back from a thread puts the list where the reader left it (SCRUM-821).
    // `footer` counts the drain as loading, which keeps the restore out of a
    // column that holds only "Loading…": it runs once, and a browser would
    // clamp it to the top there.
    <CommunityShell restoreScrollWhen={footer.kind !== "loading"}>
      <h1 className="font-montserrat text-lg font-bold">Saved</h1>
      <p className="mt-1 text-sm text-gray-500">
        Newest save first. Unsaving a post removes it from this list.
      </p>

      {footer.kind === "loading" ? (
        <p className="py-12 text-center text-sm text-gray-500">Loading…</p>
      ) : footer.kind === "error" ? (
        // Nothing here invites saving a post: the list the reader has is not
        // known to be empty, and telling them to start one would be the same
        // falsehood in a different sentence.
        <EmptyState heading="Your saved posts didn't load">
          {footer.message}
        </EmptyState>
      ) : footer.kind === "empty" ? (
        <EmptyState heading="Nothing saved yet">
          Save a post from{" "}
          <Link href="/community" className="underline">
            the feed
          </Link>{" "}
          to keep it here.
        </EmptyState>
      ) : (
        <ul className="mt-4 divide-y divide-gray-200 border-t border-gray-200">
          {posts.map((post) => (
            <PostRow
              key={post.id}
              post={post}
              canWrite
              // An unsave from here has to take the row with it, which means
              // refetching the list rather than the post.
              onChanged={() =>
                queryClient.invalidateQueries(
                  trpc.community.saved.list.pathFilter(),
                )
              }
            />
          ))}
        </ul>
      )}

      <ListFooter
        state={footer}
        onLoadMore={() => saved.fetchNextPage()}
        endNote="That's everything you've saved."
      />
    </CommunityShell>
  );
};

// Outside `Saved` so the loading state and the handle gate have the title
// too, not only the list.
const SavedPage = () => (
  <>
    <PageTitle page="Community Saved" />
    <Saved />
  </>
);

export default SavedPage;
