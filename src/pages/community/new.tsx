/**
 * The post composer.
 *
 * **A route of its own, not a modal on the feed.** The URL is shareable
 * ("start a post about parking"), and the feed stays a reading surface rather
 * than carrying a form it mostly does not need.
 *
 * **A half-written post survives a reload, Cancel and any navigation away**,
 * because the draft is kept in `sessionStorage` for the tab and the handle.
 * This comment said so from the start, but until SCRUM-811 the draft was plain
 * `useState` and any of those lost it. See `postDraft.ts`.
 *
 * **Guarded on the server**, like the feed. `communityPageGuard` makes the
 * writer a signed-in, onboarded NUCarpool user. Membership, meaning a claimed
 * handle, is Community's own rule, so it is still decided here.
 */
import Link from "next/link";
import { useRouter } from "next/router";
import { useEffect } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTRPC } from "../../utils/trpc";
import {
  POST_CONTENT_MAX_LENGTH,
  POST_TITLE_MAX_LENGTH,
} from "../../server/community/content/domain/textLimits";
import { CommunityShell, ErrorNote } from "../../components/community/shell";
import {
  HandleGate,
  MembershipLoadFailed,
} from "../../components/community/handleGate";
import { SuspendedNotice } from "../../components/community/suspendedNotice";
import { newDraftState } from "../../components/community/editDraft";
import { usePostDraft } from "../../components/community/postDraft";
import PageTitle from "../../components/PageTitle";
import { communityPageGuard } from "../../utils/community/pageGuard";

export const getServerSideProps = communityPageGuard;

const NewPost = () => {
  const trpc = useTRPC();
  const me = useQuery(trpc.community.profiles.me.queryOptions());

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
        <HandleGate reason="post" onClaimed={() => me.refetch()} />
      </CommunityShell>
    );
  }

  // In place of the composer, not above it (SCRUM-844). Every field in it
  // would end in a refusal, and a post typed out only to be refused is the
  // thing this ticket exists to stop. A draft already saved is left where it
  // is, so it comes back if the suspension is lifted.
  if (me.data.suspended) {
    return (
      <CommunityShell>
        <Link
          href="/community"
          className="text-sm text-gray-500 hover:underline"
        >
          Back to the community
        </Link>
        <h1 className="font-montserrat mt-4 text-xl font-bold">Write a post</h1>
        <SuspendedNotice member={me.data}>
          You can still read posts and replies, but you can&apos;t post until a
          moderator lifts the suspension.
        </SuspendedNotice>
      </CommunityShell>
    );
  }

  return <Composer handle={me.data.handle} />;
};

/**
 * The form itself, mounted only once the member's handle is known, because
 * the draft is stored under it (see `postDraft.ts`).
 */
const Composer = ({ handle }: { handle: string }) => {
  const router = useRouter();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const categories = useQuery(trpc.community.posts.categories.queryOptions());

  const { draft, update, discard } = usePostDraft(handle);
  const { categorySlug, title, content } = draft;

  /**
   * Default to the first category once they load, rather than shipping an
   * empty select that fails the router's `min(1)` on first submit. A restored
   * draft can name a category that has since gone, and the select would then
   * show the first option while the state still held the old slug, so that
   * is replaced too.
   */
  const firstCategory = categories.data?.[0]?.slug;
  const categoryExists =
    categories.data?.some((c) => c.slug === categorySlug) === true;
  useEffect(() => {
    if (!categoryExists && firstCategory !== undefined) {
      update({ categorySlug: firstCategory });
    }
  }, [categoryExists, firstCategory, update]);

  const create = useMutation(
    trpc.community.posts.create.mutationOptions({
      onSuccess: async (post) => {
        // Before the push: the post exists now, and coming back to the
        // composer should not offer it again.
        discard();
        await queryClient.invalidateQueries(
          trpc.community.posts.list.pathFilter(),
        );
        // Straight to the post, so the author sees what everyone else will
        // see rather than a confirmation of something they cannot inspect.
        await router.push(`/community/${post.id}`);
      },
    }),
  );

  const titleRemaining = POST_TITLE_MAX_LENGTH - title.length;
  const contentRemaining = POST_CONTENT_MAX_LENGTH - content.length;

  // The same rules the router and service apply, so the button goes dead on
  // exactly the drafts they would refuse — see `editDraft.ts`.
  const gate = newDraftState([
    { value: title, max: POST_TITLE_MAX_LENGTH },
    { value: content, max: POST_CONTENT_MAX_LENGTH },
  ]);

  /**
   * **No categories means nowhere to post**, whether none are provisioned or
   * the query failed. Before SCRUM-783 the select sat empty, Post stayed live,
   * and `categorySlug: ""` failed the router's `min(1)` with a raw issue list.
   * Saying so up front is the honest answer; the person cannot fix it.
   *
   * Still loading is not "unavailable": `categorySlug` is empty then too, so
   * the button waits, but the note does not flash up first.
   */
  const noCategories =
    categories.isError ||
    (categories.data !== undefined && categories.data.length === 0);
  // The draft's gate, without the request in flight: that half is
  // `aria-disabled` on the button, for the focus reason it gives. The
  // category has to be one that loaded, not merely non-empty: a restored
  // draft's slug would otherwise keep Post live with no categories at all.
  const canPost = gate.canSubmit && categoryExists;

  return (
    <CommunityShell>
      <Link href="/community" className="text-sm text-gray-500 hover:underline">
        Back to the community
      </Link>

      <h1 className="font-montserrat mt-4 text-xl font-bold">Write a post</h1>
      <p className="mt-1 text-sm text-gray-600">
        Posting as <span className="font-bold">{handle}</span>.
      </p>

      <form
        className="mt-6 space-y-5"
        onSubmit={(event) => {
          event.preventDefault();
          if (create.isPending || !canPost) return;
          create.mutate({ categorySlug, title, content });
        }}
      >
        <div>
          <label
            htmlFor="category"
            className="font-montserrat text-sm font-bold"
          >
            Category
          </label>
          <select
            id="category"
            value={categorySlug}
            onChange={(event) => update({ categorySlug: event.target.value })}
            className="focus:border-northeastern-red mt-2 w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm focus:outline-none"
          >
            {(categories.data ?? []).map((category) => (
              <option key={category.slug} value={category.slug}>
                {category.name}
              </option>
            ))}
          </select>
          <p className="mt-1 text-xs text-gray-500">
            {categories.data?.find((c) => c.slug === categorySlug)?.description}
          </p>
        </div>

        <div>
          <label htmlFor="title" className="font-montserrat text-sm font-bold">
            Title
          </label>
          <input
            id="title"
            value={title}
            onChange={(event) => update({ title: event.target.value })}
            placeholder="What do you want to ask or share?"
            className="focus:border-northeastern-red mt-2 w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:outline-none"
          />
          {titleRemaining <= 30 ? (
            <p
              className={`mt-1 text-xs ${
                titleRemaining < 0 ? "text-northeastern-red" : "text-gray-500"
              }`}
            >
              {titleRemaining} characters left
            </p>
          ) : null}
        </div>

        <div>
          <label
            htmlFor="content"
            className="font-montserrat text-sm font-bold"
          >
            Body
          </label>
          <textarea
            id="content"
            value={content}
            onChange={(event) => update({ content: event.target.value })}
            rows={10}
            className="focus:border-northeastern-red mt-2 w-full rounded-md border border-gray-300 px-3 py-2 text-sm leading-relaxed focus:outline-none"
          />
          {contentRemaining <= 300 ? (
            <p
              className={`mt-1 text-xs ${
                contentRemaining < 0 ? "text-northeastern-red" : "text-gray-500"
              }`}
            >
              {contentRemaining} characters left
            </p>
          ) : null}
        </div>

        <div className="flex items-center gap-3">
          {/* Pending is `aria-disabled`, not `disabled` (SCRUM-795): a browser
              blurs a focused element the moment it is disabled, which threw a
              keyboard reader to `<body>` for the round trip — and on a refusal
              left them there. The submit handler refuses the second press. */}
          <button
            type="submit"
            disabled={!canPost}
            aria-disabled={create.isPending}
            className="bg-northeastern-red font-montserrat rounded-md px-4 py-2 text-sm font-bold text-white transition-colors hover:bg-[#a60d26] disabled:opacity-40 aria-disabled:opacity-40"
          >
            {create.isPending ? "Posting…" : "Post"}
          </button>
          <Link
            href="/community"
            className="text-sm text-gray-500 hover:underline"
          >
            Cancel
          </Link>
        </div>
        {noCategories ? (
          <ErrorNote>Posting isn&apos;t available right now.</ErrorNote>
        ) : null}
        {create.error ? <ErrorNote>{create.error.message}</ErrorNote> : null}
      </form>
    </CommunityShell>
  );
};

// Outside `NewPost` so the loading state and the handle gate have the title
// too, not only the form.
const NewPostPage = () => (
  <>
    <PageTitle page="Community New Post" />
    <NewPost />
  </>
);

export default NewPostPage;
