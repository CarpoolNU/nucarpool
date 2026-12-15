/**
 * One post and its thread.
 *
 * **Every refusal here renders the same way**, because the service makes them
 * identical on purpose: a post that is deleted, moderator-hidden, or written by
 * someone the reader has a block with all arrive as NOT_FOUND, and telling them
 * apart in the UI would undo the §7.2 reasoning the server implements. A
 * failure that is *not* NOT_FOUND is not a refusal, and gets a retry instead
 * (SCRUM-792).
 *
 * **Guarded on the server**, like the feed. `communityPageGuard` decides who
 * reaches this page, so the thread's queries wait only for the post id the
 * router hands back.
 */
import Link from "next/link";
import { useRouter } from "next/router";
import { useRef, useState } from "react";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useTRPC } from "../../utils/trpc";
import { COMMENT_CONTENT_MAX_LENGTH } from "../../server/community/content/domain/textLimits";
import {
  CommunityShell,
  EmptyState,
  ErrorNote,
  ListFooter,
  LoadFailed,
} from "../../components/community/shell";
import { listFooterState } from "../../components/community/listFooterState";
import {
  isNotFound,
  readableError,
} from "../../components/community/readableError";
import { newDraftState } from "../../components/community/editDraft";
import {
  drainAfterReply,
  hasMorePages,
} from "../../components/community/drainPages";
import {
  AuthorActions,
  CommentEditor,
  PostEditor,
} from "../../components/community/authorEdit";
import {
  HandleGate,
  MembershipLoadFailed,
} from "../../components/community/handleGate";
import { HandleLink } from "../../components/community/handleLink";
import { ReportControl } from "../../components/community/reportDialog";
import { SaveButton } from "../../components/community/saveButton";
import { timeAgo } from "../../components/community/timeAgo";
import { VoteButton } from "../../components/community/voteButton";
import PageTitle from "../../components/PageTitle";
import {
  SuspendedNotice,
  canWrite,
  isSuspended,
} from "../../components/community/suspendedNotice";
import { communityPageGuard } from "../../utils/community/pageGuard";
import { communityQueryOptions } from "../../utils/community/queryOptions";

export const getServerSideProps = communityPageGuard;

const CommentComposer = ({
  postId,
  onPosted,
}: {
  postId: string;
  onPosted: () => Promise<unknown> | void;
}) => {
  const [content, setContent] = useState("");
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const trpc = useTRPC();
  const create = useMutation(
    trpc.community.comments.create.mutationOptions({
      onSuccess: async () => {
        setContent("");
        // Emptying the draft disables "Post reply" while it still has focus,
        // which drops a keyboard reader to `<body>` (SCRUM-795). The empty
        // box is where they would go next anyway.
        fieldRef.current?.focus();
        await onPosted();
      },
    }),
  );

  const remaining = COMMENT_CONTENT_MAX_LENGTH - content.length;
  // Dead exactly where the counter goes red, rather than letting the router's
  // refusal be the first the person hears of it (SCRUM-783).
  const draft = newDraftState([
    { value: content, max: COMMENT_CONTENT_MAX_LENGTH },
  ]);

  return (
    <form
      className="mt-6"
      onSubmit={(event) => {
        event.preventDefault();
        if (create.isPending || !draft.canSubmit) return;
        create.mutate({ postId, content });
      }}
    >
      <label htmlFor="comment" className="font-montserrat text-sm font-bold">
        Add a reply
      </label>
      <textarea
        ref={fieldRef}
        id="comment"
        value={content}
        onChange={(event) => setContent(event.target.value)}
        rows={3}
        className="focus:border-northeastern-red mt-2 w-full rounded-md border border-gray-300 px-3 py-2 text-sm leading-relaxed focus:outline-none"
      />
      <div className="mt-2 flex items-center justify-between">
        {/* The counter appears only as the limit comes into view. A permanent
            "0 / 2000" tells a person their reply is being measured before they
            have written anything. */}
        <span
          className={`text-xs ${remaining < 0 ? "text-northeastern-red" : "text-gray-500"}`}
        >
          {remaining <= 200 ? `${remaining} characters left` : ""}
        </span>
        {/* Pending is `aria-disabled`, not `disabled`, so focus survives the
            send — the hazard `ListFooter` documents. The submit handler is
            what refuses a second press. */}
        <button
          type="submit"
          disabled={!draft.canSubmit}
          aria-disabled={create.isPending}
          className="bg-northeastern-red font-montserrat rounded-md px-4 py-2 text-sm font-bold text-white transition-colors hover:bg-[#a60d26] disabled:opacity-40 aria-disabled:opacity-40"
        >
          {create.isPending ? "Posting…" : "Post reply"}
        </button>
      </div>
      {create.error ? <ErrorNote>{create.error.message}</ErrorNote> : null}
    </form>
  );
};

const PostDetail = () => {
  const router = useRouter();
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  // Which of the author's own things is open for editing. The post and a reply
  // are tracked separately rather than as one "what is open", because they are
  // independent rows and closing one must not close the other.
  const [editingPost, setEditingPost] = useState(false);
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);

  const raw = router.query.postId;
  const postId = Array.isArray(raw) ? raw[0] : raw;
  const enabled = typeof postId === "string";

  const me = useQuery(trpc.community.profiles.me.queryOptions());
  const post = useQuery(
    trpc.community.posts.byId.queryOptions(
      { postId: postId ?? "" },
      // No `retry` here: the app's policy already declines to retry
      // NOT_FOUND, and turning retries off as well only gave up on a dropped
      // connection after one attempt (SCRUM-792).
      { enabled, ...communityQueryOptions },
    ),
  );
  // Paged, for the reason SCRUM-680 gives: a thread that fetched one page
  // could swallow the reader's own reply if it landed past the first twenty.
  const comments = useInfiniteQuery(
    trpc.community.comments.list.infiniteQueryOptions(
      { postId: postId ?? "" },
      {
        enabled,
        getNextPageParam: (last) => last.nextCursor ?? undefined,
        ...communityQueryOptions,
      },
    ),
  );

  /**
   * Deleting the post leaves nowhere to stand: `posts.byId` would refuse the
   * next read, and the page would fall through to its "isn't available"
   * state — which is true but reads as an error rather than as the thing the
   * author just asked for. So it navigates, and `replace` rather than `push`
   * keeps Back from returning to a post that is gone.
   *
   * **The cached feeds are reset, not invalidated, before the navigation.**
   * This used to be an `invalidate()`, under a comment claiming it kept the
   * author from arriving at a cached feed still listing what they deleted. It
   * did not (SCRUM-779): the feed is unmounted here, `invalidate()` only marks
   * an unmounted query, and with `refetchOnMount: false` the mark was never
   * read. `communityQueryOptions` is what makes the feed re-ask now - but on
   * its own it would still *paint* the cached rows for one round trip first,
   * the deleted post among them, one click from "This post isn't available".
   * Resetting drops that cache, so the author lands on the feed's loading
   * state and then on the list as the server has it.
   */
  const deletePost = useMutation(
    trpc.community.posts.delete.mutationOptions({
      onSuccess: async () => {
        // `pathFilter`, the bare `[path]` key the classic `reset()` built:
        // every feed and every search, which are all this one infinite
        // query under different inputs.
        await queryClient.resetQueries(trpc.community.posts.list.pathFilter());
        await router.replace("/community");
      },
    }),
  );

  const deleteComment = useMutation(
    trpc.community.comments.delete.mutationOptions(),
  );

  if (!postId) {
    return <CommunityShell />;
  }

  // Only NOT_FOUND is the service saying the post is gone. Anything else is a
  // request that failed, and calling that a removal is how a reader on a
  // flaky connection comes to repost something that is still there.
  if (post.error && !isNotFound(post.error)) {
    return (
      <CommunityShell>
        <LoadFailed
          heading="Couldn't load this post"
          message={readableError(post.error.message)}
          busy={post.isFetching}
          onRetry={() => post.refetch()}
        />
      </CommunityShell>
    );
  }

  if (post.error) {
    return (
      <CommunityShell>
        <EmptyState heading="This post isn't available">
          It may have been removed.{" "}
          <Link href="/community" className="underline">
            Back to the community
          </Link>
        </EmptyState>
      </CommunityShell>
    );
  }

  if (!post.data) {
    return (
      <CommunityShell>
        <p className="py-12 text-center text-sm text-gray-500">Loading…</p>
      </CommunityShell>
    );
  }

  const commentPages = comments.data?.pages ?? [];
  const commentRows = commentPages.flatMap((page) => page.comments);
  const commentFooter = listFooterState({
    isLoading: comments.isLoading,
    isFetchingNextPage: comments.isFetchingNextPage,
    hasNextPage: comments.hasNextPage,
    itemCount: commentRows.length,
    pagesLoaded: commentPages.length,
    // The post's own refusal is handled above; this is the thread's, which is
    // a separate query and was going unread. "No replies yet. Be the first."
    // over a thread that failed to load is the one place in the module where
    // the false empty invites a *write* — a reply duplicating one already
    // there, which is the SCRUM-691 failure arrived at from the other side.
    error: readableError(comments.error?.message),
  });

  // "May write", not "has a handle": a suspended member has one (SCRUM-844).
  const isMember = canWrite(me.data);
  // Scoped to this post, as the classic `invalidate({ postId })` was.
  // `queryFilter` for the post, which is a plain query, and
  // `infiniteQueryFilter` for its thread: each adds its own `type` to the key,
  // and one of the wrong type would match nothing.
  const invalidatePost = () =>
    queryClient.invalidateQueries(
      trpc.community.posts.byId.queryFilter({ postId }),
    );
  const refresh = async () => {
    // Invalidation refetches the pages already held, and a new reply is on the
    // last one — so on a thread the reader has not paged through, their own
    // reply would be absent from every page on screen. Drain forward to it.
    //
    // **The seed is read back out of the cache, not off `comments`.** This
    // closure was built in an earlier render and the result it captured still
    // describes the thread as it was before the reply (SCRUM-691); the
    // refetched pages the invalidation just wrote are the current ones.
    await drainAfterReply(
      async () => {
        await Promise.all([
          invalidatePost(),
          queryClient.invalidateQueries(
            trpc.community.comments.list.infiniteQueryFilter({ postId }),
          ),
        ]);

        // The exact key the thread's own `useInfiniteQuery` caches under,
        // since `getQueryData` does not match partially.
        const refetched = queryClient.getQueryData(
          trpc.community.comments.list.infiniteQueryKey({ postId }),
        );
        return { hasNextPage: hasMorePages(refetched?.pages) };
      },
      async () => {
        const result = await comments.fetchNextPage();
        return { hasNextPage: result.hasNextPage };
      },
    );
  };

  return (
    // Back from a profile puts a long thread where the reader left it
    // (SCRUM-821). The replies are what make it long, so it waits for them as
    // the lists wait for their rows.
    <CommunityShell restoreScrollWhen={commentFooter.kind !== "loading"}>
      <Link href="/community" className="text-sm text-gray-500 hover:underline">
        Back to the community
      </Link>

      {/* At the top rather than where the reply box would be (SCRUM-844):
          the vote and save buttons beside the title are the first controls a
          suspended member meets, and they are already off. */}
      <SuspendedNotice member={me.data} />

      <article className="mt-4 flex gap-3">
        <VoteButton
          postId={post.data.id}
          voteCount={post.data.voteCount}
          viewerHasVoted={post.data.viewerHasVoted}
          canVote={isMember}
          suspended={isSuspended(me.data)}
          onChanged={invalidatePost}
        />

        <div className="min-w-0 flex-1">
          {/* Kept, and only hidden, while the editor is open (SCRUM-795): the
              page is still this post, and a page with no `h1` while editing is
              one a screen reader cannot orient in. The editor's Title field
              shows the same text, so drawing both would repeat it. */}
          <h1
            className={
              editingPost
                ? "sr-only"
                : "font-montserrat text-xl leading-tight font-bold"
            }
          >
            {post.data.title}
          </h1>
          <p className="mt-2 flex flex-wrap items-center gap-x-3 text-xs text-gray-500">
            <HandleLink handle={post.data.author.handle} />
            <span className="rounded bg-gray-100 px-1.5 py-0.5">
              {post.data.categoryName}
            </span>
            <span>{timeAgo(post.data.dateCreated)}</span>
            {post.data.edited ? <span>edited</span> : null}
            <SaveButton
              postId={post.data.id}
              viewerHasSaved={post.data.viewerHasSaved}
              canSave={isMember}
              suspended={isSuspended(me.data)}
              onChanged={invalidatePost}
            />
            {/* **No report control on your own post.** Reporting yourself files
                a real row a moderator then has to read, and the author of a
                post they want gone has Delete one button along. */}
            {post.data.viewerIsAuthor ? null : (
              <ReportControl
                targetType="POST"
                targetId={post.data.id}
                canReport={isMember}
              />
            )}
            {/* Edit and Delete are writes, so a suspended author does not get
                them either (SCRUM-844); the notice above says why. */}
            {post.data.viewerIsAuthor && isMember ? (
              <AuthorActions
                noun="post"
                busy={deletePost.isPending}
                editing={editingPost}
                onEdit={() => setEditingPost(true)}
                onDelete={() => deletePost.mutate({ postId })}
              />
            ) : null}
          </p>
          {deletePost.error ? (
            <ErrorNote>{deletePost.error.message}</ErrorNote>
          ) : null}
          {editingPost ? (
            <div className="mt-4">
              <PostEditor
                post={post.data}
                onSaved={invalidatePost}
                onCancel={() => setEditingPost(false)}
              />
            </div>
          ) : (
            /* `whitespace-pre-wrap`, not a markdown renderer. The content
               column is `VARCHAR` plain text and rendering it as markup would
               be an injection surface for a feature nobody asked for. */
            <p className="mt-4 text-base leading-relaxed whitespace-pre-wrap text-gray-800">
              {post.data.content}
            </p>
          )}
        </div>
      </article>

      <section className="mt-10 border-t border-gray-200 pt-6">
        <h2 className="font-montserrat text-sm font-bold">
          {post.data.commentCount === 1
            ? "1 reply"
            : `${post.data.commentCount} replies`}
        </h2>

        {commentFooter.kind === "loading" ? (
          <p className="mt-4 text-sm text-gray-500">Loading replies…</p>
        ) : commentFooter.kind === "error" ? (
          // The count in the heading above comes from the post, which loaded,
          // so a reader who sees "3 replies" over this can tell that the three
          // exist and that this page has not got them.
          <ErrorNote>{commentFooter.message}</ErrorNote>
        ) : commentFooter.kind === "empty" ? (
          <p className="mt-4 text-sm text-gray-500">
            No replies yet. Be the first.
          </p>
        ) : (
          <ul className="mt-4 divide-y divide-gray-100">
            {commentRows.map((comment) => (
              <li key={comment.id} className="py-4">
                <p className="flex flex-wrap items-center gap-x-3 text-xs text-gray-500">
                  <HandleLink handle={comment.author.handle} />
                  <span>{timeAgo(comment.dateCreated)}</span>
                  {comment.edited ? <span>edited</span> : null}
                  {/* No report control on your own reply — see the post's. */}
                  {comment.viewerIsAuthor ? null : (
                    <ReportControl
                      targetType="COMMENT"
                      targetId={comment.id}
                      canReport={isMember}
                    />
                  )}
                  {comment.viewerIsAuthor && isMember ? (
                    <AuthorActions
                      noun="reply"
                      editing={editingCommentId === comment.id}
                      // Scoped to the row being deleted. A shared `isPending`
                      // would grey out every reply the author wrote while one
                      // of them was being removed.
                      busy={
                        deleteComment.isPending &&
                        deleteComment.variables?.commentId === comment.id
                      }
                      onEdit={() => setEditingCommentId(comment.id)}
                      onDelete={() =>
                        deleteComment.mutate(
                          { commentId: comment.id },
                          // The thread *and* the post: `commentCount` moves
                          // with the row, so the heading above would otherwise
                          // keep counting a reply that is gone.
                          { onSuccess: () => refresh() },
                        )
                      }
                    />
                  ) : null}
                </p>
                {deleteComment.error &&
                deleteComment.variables?.commentId === comment.id ? (
                  <ErrorNote>{deleteComment.error.message}</ErrorNote>
                ) : null}
                {editingCommentId === comment.id ? (
                  <CommentEditor
                    comment={comment}
                    onSaved={() =>
                      queryClient.invalidateQueries(
                        trpc.community.comments.list.infiniteQueryFilter({
                          postId,
                        }),
                      )
                    }
                    onCancel={() => setEditingCommentId(null)}
                  />
                ) : (
                  <p className="mt-1 text-sm leading-relaxed whitespace-pre-wrap text-gray-800">
                    {comment.content}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}

        <ListFooter
          state={commentFooter}
          onLoadMore={() => comments.fetchNextPage()}
          endNote="That's every reply."
        />

        {/* Only `null` is "no handle". A failed `me` asks again here rather
            than taking the thread down with it, and one still out draws
            nothing, so the gate no longer flashes at members (SCRUM-810). */}
        {isMember ? (
          <CommentComposer postId={postId} onPosted={refresh} />
        ) : me.data === null ? (
          <div className="mt-6">
            <HandleGate reason="reply" onClaimed={refresh} />
          </div>
        ) : me.isError ? (
          <div className="mt-6">
            <MembershipLoadFailed me={me} />
          </div>
        ) : null}
      </section>
    </CommunityShell>
  );
};

// Outside `PostDetail` so each of its returns has the title. It is static on
// purpose: `pageTitle.test.ts` refuses a dynamic one, so the post's own title
// is not in it.
const PostDetailPage = () => (
  <>
    <PageTitle page="Community Post" />
    <PostDetail />
  </>
);

export default PostDetailPage;
