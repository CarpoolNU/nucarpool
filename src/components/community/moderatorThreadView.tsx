/**
 * A reported thread as a moderator sees it (SCRUM-819): the post and its
 * replies, hidden ones included and marked. What the moderation queue's
 * "View post" / "View thread" link opens, at `/community/moderate/<postId>`.
 *
 * **Why not the ordinary thread page.** That page reads through `posts.byId`
 * and `comments.list`, which apply the student visibility rules to everyone,
 * so a hidden post opened as "not available" and a hidden reply was simply
 * missing. Those reads are deliberately unchanged — hidden must stay
 * indistinguishable from absent for a student (spec §7.2) — so the moderator
 * view has its own procedure, `moderation.thread`, and this page of its own.
 *
 * **Read-only.** No vote, save, report, reply or edit control. The page exists
 * to judge content under review, and acting on it is the queue's Hide and
 * Dismiss, which are audited as decisions.
 *
 * **One read per visit, because every read writes an audit row.** The
 * procedure is a mutation so that React Query never refetches it on focus or
 * remount, and the mount effect is guarded by a ref so StrictMode's second
 * effect pass in development does not record a second visit. "Load more
 * replies" and "Try again" are deliberate reads, and each writes its own row.
 */
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import type { ModeratorThreadComment } from "../../server/community/content/public";
import { useTRPC } from "../../utils/trpc";
import { HandleLink } from "./handleLink";
import { isNotFound, readableError } from "./readableError";
import { EmptyState, ErrorNote, LoadFailed } from "./shell";
import { timeAgo } from "./timeAgo";

/**
 * The marker on hidden content. Words, not only a colour, so it reads the
 * same to a screen reader and to someone who cannot tell the tint apart.
 */
const HiddenBadge = () => (
  <span className="rounded bg-gray-800 px-1.5 py-0.5 text-[10px] font-bold tracking-wide text-white uppercase">
    Hidden
  </span>
);

/** The tint behind hidden content, so it stands out in a long thread. */
const hiddenFrame = (hidden: boolean) =>
  hidden ? "rounded-md border border-amber-300 bg-amber-50 p-3" : "";

export const ModeratorThreadView = ({ postId }: { postId: string }) => {
  const trpc = useTRPC();
  const first = useMutation(trpc.community.moderation.thread.mutationOptions());
  const more = useMutation(trpc.community.moderation.thread.mutationOptions());
  // Replies past the first page, and the cursor after them. `null` until
  // "Load more replies" has been used, so the first page's cursor applies.
  const [extra, setExtra] = useState<{
    comments: ModeratorThreadComment[];
    nextCursor: string | null;
  } | null>(null);

  const { mutate: readFirst, reset: resetFirst } = first;
  const requestedFor = useRef<string | null>(null);
  useEffect(() => {
    if (requestedFor.current === postId) return;
    requestedFor.current = postId;
    resetFirst();
    setExtra(null);
    readFirst({ postId });
  }, [postId, readFirst, resetFirst]);

  if (first.error && isNotFound(first.error)) {
    return (
      <EmptyState heading="This post isn't available">
        Its author may have deleted it.{" "}
        <Link href="/admin" className="underline">
          Back to the admin console
        </Link>
      </EmptyState>
    );
  }

  if (first.error?.data?.code === "FORBIDDEN") {
    // The tier's own sentence, which already names the remedy where there
    // is one ("Claim a community handle before moderating."). Retrying would
    // be refused the same way, so no retry is offered.
    return <EmptyState heading={first.error.message} />;
  }

  if (first.error) {
    return (
      <LoadFailed
        heading="Couldn't load this thread"
        message={readableError(first.error.message)}
        busy={first.isPending}
        onRetry={() => {
          setExtra(null);
          readFirst({ postId });
        }}
      />
    );
  }

  if (!first.data) {
    return <p className="py-12 text-center text-sm text-gray-500">Loading…</p>;
  }

  const { post } = first.data;
  const comments = [...first.data.comments, ...(extra?.comments ?? [])];
  const nextCursor = extra ? extra.nextCursor : first.data.nextCursor;

  const loadMore = async () => {
    if (!nextCursor || more.isPending) return;
    try {
      const page = await more.mutateAsync({ postId, cursor: nextCursor });
      setExtra((previous) => ({
        comments: [...(previous?.comments ?? []), ...page.comments],
        nextCursor: page.nextCursor,
      }));
    } catch {
      // Shown below from `more.error`; the button stays, so asking again is
      // one click.
    }
  };

  return (
    <>
      <p
        role="note"
        className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900"
      >
        <strong>Moderator view.</strong> Hidden content is shown here and marked
        Hidden; students can&apos;t see it. Opening this view is recorded in the
        admin audit log.
      </p>

      <article className={`mt-4 ${hiddenFrame(post.hidden)}`}>
        <h1 className="font-montserrat text-xl leading-tight font-bold">
          {post.title}
        </h1>
        <p className="mt-2 flex flex-wrap items-center gap-x-3 text-xs text-gray-500">
          <HandleLink handle={post.author.handle} />
          {post.categoryName ? (
            <span className="rounded bg-gray-100 px-1.5 py-0.5">
              {post.categoryName}
            </span>
          ) : null}
          <span>{timeAgo(post.dateCreated)}</span>
          {post.edited ? <span>edited</span> : null}
          {post.hidden ? <HiddenBadge /> : null}
        </p>
        {/* Plain text, as on the thread page: the column is `VARCHAR` and
            rendering it as markup would be an injection surface. */}
        <p className="mt-4 text-base leading-relaxed whitespace-pre-wrap text-gray-800">
          {post.content}
        </p>
      </article>

      <section className="mt-10 border-t border-gray-200 pt-6">
        {/* `commentCount` leaves hidden replies out (SCRUM-806), and this
            list shows them, so the heading says what it counts. */}
        <h2 className="font-montserrat text-sm font-bold">
          {post.commentCount === 1
            ? "1 visible reply"
            : `${post.commentCount} visible replies`}
        </h2>

        {comments.length === 0 ? (
          <p className="mt-4 text-sm text-gray-500">No replies.</p>
        ) : (
          <ul className="mt-4 space-y-2">
            {comments.map((comment) => (
              <li
                key={comment.id}
                className={`py-2 ${hiddenFrame(comment.hidden)}`}
              >
                <p className="flex flex-wrap items-center gap-x-3 text-xs text-gray-500">
                  <HandleLink handle={comment.author.handle} />
                  <span>{timeAgo(comment.dateCreated)}</span>
                  {comment.edited ? <span>edited</span> : null}
                  {comment.hidden ? <HiddenBadge /> : null}
                </p>
                <p className="mt-1 text-sm whitespace-pre-wrap text-gray-800">
                  {comment.content}
                </p>
              </li>
            ))}
          </ul>
        )}

        {more.error ? (
          <ErrorNote>{readableError(more.error.message)}</ErrorNote>
        ) : null}
        {nextCursor ? (
          <button
            type="button"
            onClick={() => void loadMore()}
            aria-disabled={more.isPending}
            className="font-montserrat focus-visible:outline-northeastern-red mt-4 rounded-md border border-gray-300 px-4 py-2 text-sm font-bold text-gray-700 focus-visible:outline-2 focus-visible:outline-offset-2"
          >
            {more.isPending ? "Loading…" : "Load more replies"}
          </button>
        ) : null}
      </section>
    </>
  );
};
