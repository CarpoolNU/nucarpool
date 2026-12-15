/**
 * One handle's profile.
 *
 * **The only place in this product where one person's output is gathered.**
 * Search deliberately accepts no author filter (SCRUM-683), so this page is
 * the single, intentional surface for "what else has this person written" —
 * which is what makes it something that can be reasoned about rather than an
 * emergent property of a dozen endpoints.
 *
 * **Member-only, unlike every other read.** Browsing a feed is what you do
 * before deciding to take part; reading one person's whole history is not. The
 * viewer having claimed a handle makes them exactly as identifiable here as
 * the person they are reading, and that symmetry is the justification for the
 * page existing. A student meets the handle gate rather than an error.
 *
 * **Every refusal renders identically** — a handle nobody claimed, a handle
 * nobody could claim, and a handle belonging to someone the reader has a block
 * with all arrive as NOT_FOUND. Distinguishing them here would undo the §7.2
 * reasoning the server implements: a page that said "this person has blocked
 * you" is the disclosure the whole scheme exists to prevent.
 *
 * **Posts only.** There is no comment history and no endpoint that would serve
 * one; see `PostService.listByHandle` for why that omission is a decision.
 *
 * **Guarded on the server**, like the feed. `communityPageGuard` makes the
 * reader a signed-in, onboarded NUCarpool user. Membership, meaning a claimed
 * handle, is Community's own rule, so it is still decided here.
 */
import Link from "next/link";
import { useRouter } from "next/router";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useTRPC } from "../../../utils/trpc";
import {
  CommunityShell,
  EmptyState,
  ListFooter,
  LoadFailed,
} from "../../../components/community/shell";
import { listFooterState } from "../../../components/community/listFooterState";
import {
  isNotFound,
  readableError,
} from "../../../components/community/readableError";
import {
  HandleGate,
  MembershipLoadFailed,
} from "../../../components/community/handleGate";
import { PostRow } from "../../../components/community/postRow";
import {
  memberSinceLabel,
  readHandleParam,
} from "../../../components/community/profileView";
import PageTitle from "../../../components/PageTitle";
import {
  SuspendedNotice,
  canWrite,
} from "../../../components/community/suspendedNotice";
import { communityPageGuard } from "../../../utils/community/pageGuard";
import { communityQueryOptions } from "../../../utils/community/queryOptions";

export const getServerSideProps = communityPageGuard;

const Profile = () => {
  const router = useRouter();
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  const handle = readHandleParam(router.query);

  const me = useQuery(trpc.community.profiles.me.queryOptions());
  // A suspended member is refused by the member tier too (SCRUM-844), so
  // `canWrite` rather than "has a handle".
  const isMember = canWrite(me.data);
  // Both queries are gated on membership as well as on the handle: a student
  // or a suspended member would get FORBIDDEN from either, and the gate or the
  // notice below is what they should see instead of an error.
  const enabled = isMember && handle !== undefined;

  const profile = useQuery(
    trpc.community.profiles.byHandle.queryOptions(
      { handle: handle ?? "" },
      // No `retry` here. This used to set `retry: false` on the grounds that
      // NOT_FOUND gets the same answer twice — but the app's policy already
      // declines to retry NOT_FOUND, so all the flag did was give up on a
      // dropped connection after one attempt (SCRUM-792).
      { enabled },
    ),
  );
  const posts = useInfiniteQuery(
    trpc.community.profiles.posts.infiniteQueryOptions(
      { handle: handle ?? "" },
      {
        enabled,
        getNextPageParam: (last) => last.nextCursor ?? undefined,
        ...communityQueryOptions,
      },
    ),
  );

  if (handle === undefined) {
    return <CommunityShell />;
  }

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
        <h1 className="font-montserrat text-lg font-bold">Profiles</h1>
        <p className="mt-1 max-w-prose text-sm text-gray-500">
          Reading someone&rsquo;s posting history is a step past reading the
          board. Claiming a handle makes you as visible here as the person you
          are reading, which is the only reason this page exists.
        </p>
        <div className="mt-6">
          <HandleGate
            reason="see profiles"
            onClaimed={() =>
              Promise.all([
                queryClient.invalidateQueries(
                  trpc.community.profiles.byHandle.queryFilter({ handle }),
                ),
                queryClient.invalidateQueries(
                  trpc.community.profiles.posts.infiniteQueryFilter({
                    handle,
                  }),
                ),
              ])
            }
          />
        </div>
      </CommunityShell>
    );
  }

  // The member tier refuses a suspended profile, so the page says that rather
  // than reading the profile only to show its FORBIDDEN (SCRUM-844).
  if (me.data.suspended) {
    return (
      <CommunityShell>
        <h1 className="font-montserrat text-lg font-bold">Profiles</h1>
        <SuspendedNotice member={me.data}>
          Profiles aren&apos;t available while it is. You can still read posts
          and replies on the board.
        </SuspendedNotice>
      </CommunityShell>
    );
  }

  // **One refusal for every reason there might be one.** The profile query is
  // what decides, because it is the one that resolves the handle; the post
  // list refuses on exactly the same grounds and would say exactly the same
  // thing.
  //
  // **A failure that is not NOT_FOUND is not a refusal.** A 500 or a dropped
  // connection says nothing about the handle, and "No one is posting under
  // that handle" over one is a false statement about a person (SCRUM-792).
  if (profile.error && !isNotFound(profile.error)) {
    return (
      <CommunityShell>
        <LoadFailed
          heading="Couldn't load this profile"
          message={readableError(profile.error.message)}
          busy={profile.isFetching}
          onRetry={() => profile.refetch()}
        />
      </CommunityShell>
    );
  }

  if (profile.error) {
    return (
      <CommunityShell>
        <EmptyState heading="This profile isn't available">
          No one is posting under that handle.{" "}
          <Link href="/community" className="underline">
            Back to the community
          </Link>
        </EmptyState>
      </CommunityShell>
    );
  }

  if (!profile.data) {
    return (
      <CommunityShell>
        <p className="py-12 text-center text-sm text-gray-500">Loading…</p>
      </CommunityShell>
    );
  }

  const pages = posts.data?.pages ?? [];
  const rows = pages.flatMap((page) => page.posts);
  const footer = listFooterState({
    isLoading: posts.isLoading,
    isFetchingNextPage: posts.isFetchingNextPage,
    hasNextPage: posts.hasNextPage,
    itemCount: rows.length,
    pagesLoaded: pages.length,
    // The profile query is what decides the page-level refusal above, but it
    // is not this list's query: a page of posts can fail on its own, and
    // "No posts yet" under a handle whose posts did not load says something
    // about a person rather than about a request (SCRUM-692).
    error: readableError(posts.error?.message),
  });

  const isSelf = me.data?.handle === profile.data.handle;

  return (
    // Back from a thread puts the posts where the reader left them
    // (SCRUM-821). Only this return opts in: every one above it is a state
    // with no list to scroll.
    <CommunityShell restoreScrollWhen={footer.kind !== "loading"}>
      <Link href="/community" className="text-sm text-gray-500 hover:underline">
        Back to the community
      </Link>

      <header className="mt-4 border-b border-gray-200 pb-5">
        <h1 className="font-montserrat text-xl leading-tight font-bold">
          {profile.data.handle}
        </h1>
        {/* The join month and nothing else. There is no real name to show, no
            carpool role, and no count of votes received — see `public.ts`. */}
        <p className="mt-1 text-sm text-gray-500">
          {isSelf ? "Your handle · member since " : "Member since "}
          {memberSinceLabel(profile.data.memberSince)}
        </p>
      </header>

      {footer.kind === "loading" ? (
        <p className="py-12 text-center text-sm text-gray-500">
          Loading posts…
        </p>
      ) : footer.kind === "error" ? (
        <EmptyState heading="These posts didn't load">
          {footer.message}
        </EmptyState>
      ) : footer.kind === "empty" ? (
        <EmptyState heading="No posts yet">
          {isSelf ? (
            <>
              <Link href="/community/new" className="underline">
                Write your first one
              </Link>
            </>
          ) : (
            <>
              {profile.data.handle} hasn&rsquo;t written a post yet. Replies
              aren&rsquo;t listed here.
            </>
          )}
        </EmptyState>
      ) : (
        <ul className="mt-2 divide-y divide-gray-200">
          {rows.map((post) => (
            <PostRow
              key={post.id}
              post={post}
              canWrite
              // Voting or saving from here changes the row in place, so the
              // list this page is showing is the one to refetch.
              onChanged={() =>
                queryClient.invalidateQueries(
                  trpc.community.profiles.posts.infiniteQueryFilter({
                    handle,
                  }),
                )
              }
            />
          ))}
        </ul>
      )}

      <ListFooter
        state={footer}
        onLoadMore={() => posts.fetchNextPage()}
        endNote={
          isSelf
            ? "That's every post you've written."
            : `That's every post ${profile.data.handle} has written.`
        }
      />
    </CommunityShell>
  );
};

// Outside `Profile` so each of its returns has the title. It is static on
// purpose: `pageTitle.test.ts` refuses a dynamic one, so the handle is not in it.
const ProfilePage = () => (
  <>
    <PageTitle page="Community Profile" />
    <Profile />
  </>
);

export default ProfilePage;
