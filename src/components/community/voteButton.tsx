/**
 * The upvote control.
 *
 * **It calls two distinct procedures, never a toggle** — which is the UI half
 * of the guarantee `VoteService` makes server-side (spec §10.1). The button
 * reads the current state to decide *which* of the two to call, but a retry of
 * either one repeats the user's intent rather than inverting it.
 *
 * **It is the one write surface that needs its own error state**, and not for
 * the reason it first appears. It is not optimistic — it holds while pending
 * and refetches through `onSettled` — so there is no optimistic count to roll
 * back. The problem is the opposite: because the refetch restores the correct
 * count on any outcome, a refused vote otherwise produces *nothing a user can
 * perceive*. The button re-enables, the number is unchanged, and a rate-limited
 * vote looks exactly like a vote that worked on a post already at that count.
 *
 * **Its name carries the count** (SCRUM-795). An `aria-label` replaces the
 * button's contents, so the old "Upvote this post" meant a screen reader never
 * heard the number on screen. The name is the action and the count; the voted
 * state is `aria-pressed`, and is not also spelled into the name, so a toggle
 * is not announced as one thing pressed and another unpressed.
 *
 * Product UI — merges into NUCarpool.
 */
import { useMutation } from "@tanstack/react-query";
import { useTRPC } from "../../utils/trpc";
import { ErrorNote } from "./shell";
import { SUSPENDED } from "./suspendedNotice";

export const VoteButton = ({
  postId,
  voteCount,
  viewerHasVoted,
  canVote,
  suspended,
  onChanged,
}: {
  postId: string;
  voteCount: number;
  viewerHasVoted: boolean;
  /** False for a student, who has no handle, and for a suspended member. */
  canVote: boolean;
  /**
   * Which of those two the reader is, so the disabled control's tooltip names
   * the right one (SCRUM-845). A suspended member has a handle, and telling
   * them to choose one contradicts the notice above the page.
   */
  suspended: boolean;
  onChanged: () => Promise<unknown> | void;
}) => {
  const trpc = useTRPC();
  const settled = () => onChanged();
  const vote = useMutation(
    trpc.community.votes.vote.mutationOptions({ onSettled: settled }),
  );
  const unvote = useMutation(
    trpc.community.votes.unvote.mutationOptions({ onSettled: settled }),
  );
  const pending = vote.isPending || unvote.isPending;

  // Both are reset on click, so at most one of them is ever holding an error:
  // a refusal followed by a successful vote does not leave the refusal on
  // screen. Without the reset, the two mutations keep independent error state
  // and the stale one would outlive the attempt that produced it.
  const error = vote.error ?? unvote.error;

  const act = () => {
    // The guard `disabled` used to be. See the button for why it is not.
    if (pending) return;
    vote.reset();
    unvote.reset();
    (viewerHasVoted ? unvote : vote).mutate({ postId });
  };

  return (
    // The column wrapper exists so the refusal can be read. The no-shrink
    // utility moves here from the button, and the gutter widens only while a
    // message is on screen — acceptable because that state is rare and
    // transient, and far cheaper than threading per-row error state through
    // both the feed and the post page. The button keeps its own fixed width so
    // the hit target does not move.
    <div
      className={`flex shrink-0 flex-col items-center ${error ? "w-28" : "w-12"}`}
    >
      {/* **`aria-disabled` while pending, never `disabled`** — the hazard
          `ListFooter` documents. A browser blurs a focused element the instant
          it is disabled, so every vote threw a keyboard reader to `<body>`.
          `act` refuses the second press instead.

          `disabled` stays for a reader without a handle, which is a standing
          state rather than one the button enters while it holds focus. */}
      <button
        type="button"
        disabled={!canVote}
        aria-disabled={pending}
        aria-busy={pending}
        aria-pressed={viewerHasVoted}
        aria-label={`Upvote, ${voteCount === 1 ? "1 vote" : `${voteCount} votes`}`}
        title={
          canVote
            ? undefined
            : suspended
              ? SUSPENDED
              : "Choose a handle to vote"
        }
        onClick={act}
        className={`focus-visible:outline-northeastern-red flex w-12 flex-col items-center gap-0.5 rounded-md py-1.5 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-wait aria-disabled:opacity-50 ${
          viewerHasVoted
            ? "bg-light-red text-northeastern-red"
            : "text-gray-500 hover:bg-gray-100 hover:text-gray-700"
        }`}
      >
        {/* A caret, not an emoji: it inherits `currentColor`, so the active state
          is carried by the same token as the count beneath it. */}
        <svg viewBox="0 0 16 16" aria-hidden="true" className="h-3.5 w-3.5">
          <path d="M8 2.5 14.5 11h-13z" fill="currentColor" />
        </svg>
        <span
          className={`font-montserrat text-sm tabular-nums ${
            viewerHasVoted ? "font-bold" : ""
          }`}
        >
          {voteCount}
        </span>
      </button>

      {/* `ErrorNote` already carries role="alert", so the refusal is announced
          without any further ARIA work. */}
      {error ? <ErrorNote>{error.message}</ErrorNote> : null}
    </div>
  );
};
