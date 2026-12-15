/**
 * The admin console's Community moderation queue: `community.moderation.queue`,
 * `.review`, `.identify`, `.suspend` and `.unsuspend`, for staff who can
 * already reach `/admin`.
 *
 * Ported from the sibling repo's standalone harness page
 * (`nucarpool-community@7d69b96`, `src/pages/community/moderation.tsx`), minus
 * its dev sign-in and Community's student-facing chrome. `admin.tsx`'s
 * `getServerSideProps` is what guarantees a non-`USER` session here, and
 * `communityModeratorProcedure` checks the same tier again on every call.
 *
 * **There is no reporter on this page, and that is the wire's doing.** A
 * queued report carries the reported handle and nothing that identifies who
 * filed it (spec §13.1, §13.4), so there is nothing to display. The suite
 * plants reporter values beside the wire shape and asserts that none of them
 * renders, so a future field added to `QueuedReport` cannot reach the screen
 * just because a card spreads it.
 *
 * **Two moderators in the queue at once is the ordinary case**, not an edge
 * one. A report someone else has already resolved comes back `CONFLICT`, and
 * this page says so in plain words and refetches, rather than showing the
 * transport's error as though the moderator had done something wrong.
 *
 * **Reaching `/admin` is not enough to moderate.** The moderator tier also
 * needs a Community handle, and no staff member has one until they claim it.
 * When the queue is refused for that reason, this page shows the handle gate
 * in place of the refusal (SCRUM-784). Before that, the only thing on offer
 * was a "Try again" that could never succeed. A staff member whose handle is
 * suspended is refused too, and is told about the suspension instead
 * (SCRUM-845).
 *
 * **"Community reports", never "Reports".** The console's existing Reports tab
 * is carpool reports (`AdminReports`). The two queues share a status
 * vocabulary and nothing else, which is also why Community's `ReportStatus` is
 * imported under an alias: `AdminReports` already imports Prisma's.
 *
 * Mounted by `admin.tsx` for the sidebar's "Community" option, and only while
 * `NEXT_PUBLIC_COMMUNITY_ENABLED` is on: both the sidebar entry and the
 * page's branch check the flag (SCRUM-767).
 */
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useTRPC } from "../../utils/trpc";
import { communityQueryOptions } from "../../utils/community/queryOptions";
import useIsHydrated from "../../utils/useIsHydrated";
import { EmptyState, ErrorNote, ListFooter } from "../community/shell";
import { HandleGate } from "../community/handleGate";
import { SuspendedNotice } from "../community/suspendedNotice";
import { listFooterState } from "../community/listFooterState";
import {
  queueViewState,
  urgentBannerState,
  type QueueFilter,
  type ViewerHandle,
} from "../community/moderationQueueView";
import {
  identityPanelState,
  type IdentityPanelState,
} from "../community/identityPanel";
import {
  suspensionPanelState,
  suspensionSentence,
  type SuspensionAction,
  type SuspensionPanelState,
} from "../community/suspensionPanel";
import { REPORT_REASONS } from "../community/reportReasons";
import { profileHref } from "../community/profileView";
import { REVIEW_NOTE_MAX_LENGTH } from "../../server/community/moderation/domain/reportLimits";
import {
  UNKNOWN_REPORTED_HANDLE,
  type QueuedReport,
  type ReportStatus as CommunityReportStatus,
  type SuspensionResult,
} from "../../server/community/moderation/public";

const STATUSES: ReadonlyArray<{
  value: CommunityReportStatus;
  label: string;
}> = [
  { value: "OPEN", label: "Open" },
  { value: "REVIEWED", label: "Hidden" },
  { value: "DISMISSED", label: "Dismissed" },
];

const reasonLabel = (reason: QueuedReport["reason"]) =>
  REPORT_REASONS.find((option) => option.value === reason)?.label ?? reason;

type Decision = "HIDE" | "DISMISS";

/**
 * The audited unmasking control.
 *
 * **It says what it costs before it is pressed, not after.** Resolving an
 * identity writes two rows to the platform's admin audit log and is the one
 * action in Community that undoes pseudonymity (spec §13.3), so the warning
 * belongs on the button rather than in a confirmation nobody reads.
 *
 * **It is offered on resolved reports too.** A referral to student conduct
 * usually follows a hide, so hiding this once the report leaves the Open tab
 * would put the escalation behind the one decision that most often precedes
 * it.
 */
const IdentityPanel = ({
  state,
  handle,
  onIdentify,
}: {
  state: IdentityPanelState;
  handle: string;
  onIdentify: () => void;
}) => {
  if (state.kind === "account") {
    return (
      <div className="mt-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm">
        <p className="font-montserrat text-xs font-bold tracking-wide text-amber-900 uppercase">
          Identified — this was logged
        </p>
        <p className="mt-1 text-gray-900">
          {handle} is {state.account.name ?? "a user with no name on record"}
        </p>
        <p className="text-gray-700">
          {state.account.email ?? "No email on record."}
        </p>
      </div>
    );
  }

  if (state.kind === "noAccount") {
    return (
      <p className="mt-3 text-sm text-gray-500">
        {handle} has no platform account any more. The attempt was logged.
      </p>
    );
  }

  const resolving = state.kind === "resolving";
  return (
    <div className="mt-3">
      {/* The refusal sits above the control rather than replacing it. A
          failure here is usually transient — the host's identity lookup was
          unreachable — and taking the button away with it would leave no way
          to try again short of re-querying, which also throws away the queue
          the moderator was working through. */}
      {state.kind === "error" ? <ErrorNote>{state.message}</ErrorNote> : null}
      <button
        type="button"
        onClick={() => {
          if (!resolving) onIdentify();
        }}
        aria-disabled={resolving}
        className={`focus-visible:outline-northeastern-red text-sm underline focus-visible:outline-2 focus-visible:outline-offset-2 ${
          resolving
            ? "cursor-wait text-gray-400"
            : "text-gray-700 hover:text-gray-900"
        }`}
      >
        {resolving ? "Identifying…" : `Identify ${handle}`}
      </button>
      <p className="mt-1 text-xs text-gray-500">
        Shows the real name and email behind the handle, and writes it to the
        admin audit log.
      </p>
    </div>
  );
};

/**
 * Suspending the reported member, and lifting it (SCRUM-844).
 *
 * **Both are offered until this page knows which applies.** The queue does
 * not say whether a member is suspended, and adding that would put a
 * moderator's decision about someone on every queued report. So before
 * anyone here has asked, the card offers both. Each is safe to press in
 * either state: the server answers with the state afterwards and whether
 * this call moved it, and from then on the card offers only the one that
 * would change something.
 *
 * **No confirm, unlike Hide.** A suspension is undone from the same card, by
 * the same moderator, and nothing is taken down. Hide sits behind a confirm
 * because nothing on this page can reverse it.
 *
 * **Offered on resolved reports too**, as Identify is: a suspension usually
 * follows a hide, which moves the report off the Open tab.
 */
const SuspensionPanel = ({
  state,
  handle,
  busy,
  onChange,
}: {
  state: SuspensionPanelState;
  handle: string;
  /** Some suspend or lift is in flight; only one is attempted at a time. */
  busy: boolean;
  onChange: (action: SuspensionAction) => void;
}) => {
  const { known, pending, error } = state;
  const offerSuspend = known === null || !known.suspended;
  const offerLift = known === null || known.suspended;

  const control = (
    action: SuspensionAction,
    label: string,
    busyLabel: string,
  ) => (
    <button
      type="button"
      onClick={() => {
        if (!busy) onChange(action);
      }}
      aria-disabled={busy}
      className={`focus-visible:outline-northeastern-red text-sm underline focus-visible:outline-2 focus-visible:outline-offset-2 ${
        busy ? "cursor-wait text-gray-400" : "text-gray-700 hover:text-gray-900"
      }`}
    >
      {pending === action ? busyLabel : label}
    </button>
  );

  return (
    <div className="mt-3">
      {known ? (
        <p role="status" className="text-sm font-bold text-gray-900">
          {suspensionSentence(known)}
        </p>
      ) : null}
      {/* Above the control rather than in place of it, for the reason the
          identify refusal gives. */}
      {error !== null ? <ErrorNote>{error}</ErrorNote> : null}
      <div className="flex flex-wrap gap-x-4">
        {offerSuspend
          ? control("suspend", `Suspend ${handle}`, "Suspending…")
          : null}
        {offerLift
          ? control("unsuspend", `Lift ${handle}'s suspension`, "Lifting…")
          : null}
      </div>
      <p className="mt-1 text-xs text-gray-500">
        A suspended member can still read, but cannot post, reply, vote, save or
        report until it is lifted. Both are written to the admin audit log.
      </p>
    </div>
  );
};

const ReportCard = ({
  report,
  busy,
  reviewingThis,
  error,
  identity,
  suspension,
  suspensionBusy,
  onReview,
  onIdentify,
  onSuspension,
}: {
  report: QueuedReport;
  /** Some review is in flight; only one is attempted at a time. */
  busy: boolean;
  /** The review in flight, if any, is this card's. */
  reviewingThis: boolean;
  /** A refusal for this report that is not the already-resolved case. */
  error: string | null;
  identity: IdentityPanelState;
  suspension: SuspensionPanelState;
  suspensionBusy: boolean;
  onReview: (decision: Decision, note: string) => void;
  onIdentify: () => void;
  onSuspension: (action: SuspensionAction) => void;
}) => {
  const [note, setNote] = useState("");
  const noteId = `review-note-${report.id}`;
  const noun = report.targetType === "POST" ? "post" : "reply";

  // `aria-disabled`, not `disabled`, for the reason `ListFooter` gives: a
  // browser drops focus the moment a focused button is disabled.
  const decide = (decision: Decision) => () => {
    if (!busy) onReview(decision, note.trim());
  };

  /**
   * Hide sits behind an inline confirm (SCRUM-796), as Delete does in
   * `AuthorActions`. It takes the content down and resolves every other open
   * report on it at once. Once the report leaves the Open tab, nothing on this
   * page can undo that, so a single stray click should not be enough. Dismiss
   * needs no confirm: it resolves only its own report, and taking content down
   * is the opposite of what it does.
   *
   * **Focus moves for the reasons `AuthorActions` gives.** The confirm lands on
   * "Keep it", never on "Yes, hide", so a second press of the same key backs
   * out instead of hiding. "Keep it" returns focus to Hide.
   */
  const [confirmingHide, setConfirmingHide] = useState(false);
  const hideRef = useRef<HTMLButtonElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const backingOut = useRef(false);
  useEffect(() => {
    if (confirmingHide) {
      keepRef.current?.focus();
    } else if (backingOut.current) {
      backingOut.current = false;
      hideRef.current?.focus();
    }
  }, [confirmingHide]);

  const otherOpen = Math.max(report.openReportCount - 1, 0);

  // The card wraps long unbroken strings for everything in it — the reporter's
  // message, the snapshot, the handle — for the reason the Community reading
  // column in `shell.tsx` gives (SCRUM-787). This page is not inside that
  // column, so it states the rule for itself.
  return (
    <li className="py-4 wrap-anywhere">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="font-montserrat text-sm font-bold text-gray-900">
          {/* The badge is on the card rather than only on the filtered tab,
              because the report a moderator most needs to recognise is the one
              they met while looking for something else. */}
          {report.urgent ? (
            <span className="bg-northeastern-red mr-2 rounded-full px-2 py-0.5 align-middle text-[10px] tracking-wide text-white uppercase">
              Urgent
            </span>
          ) : null}
          {reasonLabel(report.reason)}
        </p>
        <p className="text-xs text-gray-500">
          {report.targetType === "POST" ? "Post" : "Reply"} by{" "}
          {/* The missing-profile label is not a handle anyone holds, so it is
              not a link: one would invite a moderator to look for the person
              behind it (SCRUM-799). */}
          {report.reportedHandle === UNKNOWN_REPORTED_HANDLE ? (
            report.reportedHandle
          ) : (
            <Link
              href={profileHref(report.reportedHandle)}
              className="underline"
            >
              {report.reportedHandle}
            </Link>
          )}{" "}
          · {report.dateCreated.toLocaleString()}
        </p>
      </div>

      {/* Where the content lives, and how much weight is on it (SCRUM-796).
          A new tab, so that working through the queue does not lose it: coming
          back would remount this page and re-read the queue from page one,
          dropping any note a moderator had typed.

          **The moderator view, not the thread page** (SCRUM-819). The thread
          page applies the student rules to everyone, so it refused a hidden
          post and left a hidden reply out — and hidden targets are most of
          what sits in the Open queue. The moderator view shows them, marked,
          and audits the read. */}
      <p className="mt-1 flex flex-wrap gap-x-3 text-xs text-gray-600">
        {report.postId ? (
          <Link
            href={`/community/moderate/${report.postId}`}
            target="_blank"
            rel="noreferrer"
            className="focus-visible:outline-northeastern-red underline hover:text-gray-900 focus-visible:outline-2 focus-visible:outline-offset-2"
          >
            {report.targetType === "POST" ? "View post" : "View thread"}
            <span className="sr-only"> (opens in a new tab)</span>
          </Link>
        ) : null}
        {report.openReportCount > 0 ? (
          <span>
            {report.openReportCount === 1
              ? `1 open report on this ${noun}`
              : `${report.openReportCount} open reports on this ${noun}`}
          </span>
        ) : null}
      </p>

      {/* Both of these were written by members, and are rendered as text
          children only, never as HTML — the rule `AdminReports` states for
          the carpool queue. */}
      {report.message ? (
        <p className="mt-2 text-sm whitespace-pre-wrap text-gray-800">
          {report.message}
        </p>
      ) : (
        <p className="mt-2 text-sm text-gray-400">
          No message from the reporter.
        </p>
      )}

      {/* The content as it was when it was reported, so the decision does not
          depend on the author not having edited it since. */}
      <blockquote className="mt-2 border-l-2 border-gray-300 pl-3 text-sm whitespace-pre-wrap text-gray-600">
        {report.contentSnapshot ?? "No snapshot was kept."}
      </blockquote>

      {report.status === "OPEN" ? (
        <div className="mt-3">
          <label htmlFor={noteId} className="block text-xs text-gray-600">
            Note (optional, kept with the review)
          </label>
          <textarea
            id={noteId}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            rows={2}
            maxLength={REVIEW_NOTE_MAX_LENGTH}
            className="focus:border-northeastern-red mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:outline-none"
          />
          {error ? <ErrorNote>{error}</ErrorNote> : null}
          {/* Keyed, so React never reconciles Hide's DOM node into "Yes,
              hide" and leaves focus on the destructive answer, even for the
              one frame before the effect above moves it. */}
          {confirmingHide ? (
            <div
              key="confirm-hide"
              className="mt-2 flex flex-wrap items-center justify-end gap-3"
            >
              <span className="text-sm text-gray-700">
                {otherOpen === 0
                  ? `Hide this ${noun}?`
                  : otherOpen === 1
                    ? `Hide this ${noun} and resolve 1 other open report on it?`
                    : `Hide this ${noun} and resolve ${otherOpen} other open reports on it?`}
              </span>
              <button
                type="button"
                onClick={decide("HIDE")}
                aria-disabled={busy}
                className={`bg-northeastern-red font-montserrat focus-visible:outline-northeastern-red rounded-md px-3 py-1.5 text-sm font-bold text-white focus-visible:outline-2 focus-visible:outline-offset-2 ${
                  busy ? "cursor-wait opacity-50" : "hover:bg-[#a60d26]"
                }`}
              >
                {reviewingThis ? "Hiding…" : "Yes, hide"}
              </button>
              <button
                ref={keepRef}
                type="button"
                aria-disabled={busy}
                onClick={() => {
                  if (busy) return;
                  backingOut.current = true;
                  setConfirmingHide(false);
                }}
                className={`focus-visible:outline-northeastern-red rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 focus-visible:outline-2 focus-visible:outline-offset-2 ${
                  busy ? "cursor-wait opacity-50" : "hover:border-gray-400"
                }`}
              >
                Keep it
              </button>
            </div>
          ) : (
            <div
              key="decide"
              className="mt-2 flex items-center justify-end gap-3"
            >
              <button
                type="button"
                onClick={decide("DISMISS")}
                aria-disabled={busy}
                className={`focus-visible:outline-northeastern-red rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 focus-visible:outline-2 focus-visible:outline-offset-2 ${
                  busy ? "cursor-wait opacity-50" : "hover:border-gray-400"
                }`}
              >
                Dismiss
              </button>
              <button
                ref={hideRef}
                type="button"
                onClick={() => {
                  if (!busy) setConfirmingHide(true);
                }}
                aria-disabled={busy}
                className={`bg-northeastern-red font-montserrat focus-visible:outline-northeastern-red rounded-md px-3 py-1.5 text-sm font-bold text-white focus-visible:outline-2 focus-visible:outline-offset-2 ${
                  busy ? "cursor-wait opacity-50" : "hover:bg-[#a60d26]"
                }`}
              >
                Hide
              </button>
            </div>
          )}
        </div>
      ) : null}

      <IdentityPanel
        state={identity}
        handle={report.reportedHandle}
        onIdentify={onIdentify}
      />

      {/* The missing-profile label names nobody, so there is no one to
          suspend, and the server would refuse it. */}
      {report.reportedHandle === UNKNOWN_REPORTED_HANDLE ? null : (
        <SuspensionPanel
          state={suspension}
          handle={report.reportedHandle}
          busy={suspensionBusy}
          onChange={onSuspension}
        />
      )}
    </li>
  );
};

const CommunityModeration = () => {
  // Held for the reason `AdminAuditLog` gives: `/admin` is server-rendered,
  // and a phone's hydration pass can mount this for one discarded render.
  const isHydrated = useIsHydrated();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<CommunityReportStatus>("OPEN");
  const [urgentOnly, setUrgentOnly] = useState(false);
  // What the last review came to. Page-level rather than on the card, because
  // a resolved report leaves the Open queue and takes a card-level message
  // with it.
  const [notice, setNotice] = useState<string | null>(null);

  // Both filters are part of the query key, so changing either starts a fresh
  // paged query rather than replaying a cursor issued under the other one. A
  // keyset cursor is a point in an order, and the order is the same under
  // either filter — but the rows it skips over are not, so a cursor from the
  // wide queue would land mid-page in the narrow one.
  //
  // **The app's retry policy, not the harness page's `retry: false`.** That
  // page turned retries off because its only way to try again was switching
  // tabs. This one has "Try again" on the error state, and
  // `defaultQueryOptions` already treats `FORBIDDEN` — a non-moderator — as
  // final, so what is left to retry is the transient failure it exists for.
  const queue = useInfiniteQuery(
    trpc.community.moderation.queue.infiniteQueryOptions(
      { status, urgentOnly },
      {
        enabled: isHydrated,
        getNextPageParam: (last) => last.nextCursor ?? undefined,
        ...communityQueryOptions,
      },
    ),
  );

  // `pathFilter`, not `queryFilter`: the queue is an infinite query, and a
  // `type: "query"` filter would never match it.
  const invalidateQueue = () =>
    queryClient.invalidateQueries(trpc.community.moderation.queue.pathFilter());

  const review = useMutation(
    trpc.community.moderation.review.mutationOptions({
      onSuccess: (result) => {
        setNotice(
          result.status === "DISMISSED"
            ? result.targetRestored
              ? "Report dismissed. The content had been hidden automatically, and is visible again."
              : "Report dismissed."
            : result.targetHidden
              ? "Hidden. Every other open report on it is resolved too."
              : "Report resolved. The content was already hidden or gone.",
        );
        void invalidateQueue();
      },
      onError: (error) => {
        // **Plain, and not an error.** Someone else got there first, which on
        // a shared queue is expected; the refetch is what drops the report.
        if (error.data?.code === "CONFLICT") {
          setNotice("Someone else reviewed this report.");
          void invalidateQueue();
        }
      },
    }),
  );

  /**
   * One mutation for every card, which is why `identityPanelState` exists:
   * React Query's `data` is page-wide, and a resolved name shown under the
   * wrong handle is the worst bug this page could have.
   *
   * **No `onSuccess` invalidation.** Identifying changes nothing about the
   * queue — the report is untouched — so refetching it would only throw the
   * answer away.
   */
  const identify = useMutation(
    trpc.community.moderation.identify.mutationOptions(),
  );

  /**
   * Suspend and lift (SCRUM-844): two procedures, so two mutations, and only
   * ever one of them in use. Pressing either resets the other, so whichever is
   * not idle is the last request, and its variables say which card asked.
   *
   * **Answers are kept by handle, outside both mutations.** A mutation holds
   * only its latest result, and a suspension is a fact about the member that
   * every card naming them should show — including after a lift has replaced
   * the suspend that produced it. No queue invalidation, for the reason
   * `identify` gives: the reports are untouched.
   */
  const [suspensions, setSuspensions] = useState<
    ReadonlyMap<string, SuspensionResult>
  >(() => new Map());
  const remember = (result: SuspensionResult) =>
    setSuspensions((previous) => new Map(previous).set(result.handle, result));
  const suspend = useMutation(
    trpc.community.moderation.suspend.mutationOptions({
      onSuccess: remember,
    }),
  );
  const unsuspend = useMutation(
    trpc.community.moderation.unsuspend.mutationOptions({
      onSuccess: remember,
    }),
  );
  const suspensionBusy = suspend.isPending || unsuspend.isPending;
  const lastSuspension =
    suspend.status !== "idle"
      ? { mutation: suspend, action: "suspend" as const }
      : unsuspend.status !== "idle"
        ? { mutation: unsuspend, action: "unsuspend" as const }
        : null;
  const suspensionRequest =
    lastSuspension?.mutation.variables === undefined
      ? null
      : {
          reportId: lastSuspension.mutation.variables.reportId,
          action: lastSuspension.action,
          isPending: lastSuspension.mutation.isPending,
          error: lastSuspension.mutation.error?.message ?? null,
        };
  const changeSuspension = (reportId: string, action: SuspensionAction) => {
    if (suspensionBusy) return;
    if (action === "suspend") {
      unsuspend.reset();
      suspend.mutate({ reportId });
    } else {
      suspend.reset();
      unsuspend.mutate({ reportId });
    }
  };

  /**
   * Every control that re-queries goes through here.
   *
   * **The resets are owed by all of them.** A new query replaces the cards,
   * so a review refusal or a resolved identity left behind would be stranded
   * over whichever report happened to take its place — and for the identity
   * that means a real name under the wrong handle. One function is what keeps
   * another control from forgetting one.
   *
   * **A suspension refusal is reset; a suspension answer is not.** The
   * refusal is about a button on a card that may be gone. The answer is about
   * a member, kept by handle, so it is still true on whichever tab their other
   * reports are on.
   */
  const showFilter = ({ status: next, urgentOnly: urgent }: QueueFilter) => {
    setStatus(next);
    setUrgentOnly(urgent);
    setNotice(null);
    review.reset();
    identify.reset();
    suspend.reset();
    unsuspend.reset();
  };

  /**
   * Re-reads the queue under the same filters (SCRUM-796). Remounting already
   * re-reads it (`communityQueryOptions`), but a moderator who stays on the
   * page would otherwise wait for their own next review to see reports filed
   * since — urgent ones included.
   *
   * **Not on window focus, and not on a timer.** Every queue read writes a
   * moderator audit row, so a read nobody asked for is a line in the trail
   * nobody chose to make. A button is a deliberate read.
   *
   * **It owes two of `showFilter`'s three resets, not the identity.** The
   * notice and a card's refusal describe the queue as it was. A resolved
   * identity is bound to its report id by `identityPanelState`, not to a
   * position, so it stays on the right card whatever the refetch brings in,
   * and dropping it would only make the moderator log a second lookup to get
   * it back. `refetch` re-reads every page already held, as "Try again" does.
   */
  const refresh = () => {
    if (queue.isFetching) return;
    setNotice(null);
    review.reset();
    void queue.refetch();
  };

  /**
   * Whether this staff member has a handle, read only after the queue refuses
   * them (SCRUM-784).
   *
   * **Only after a `FORBIDDEN`, so a moderator who can see the queue costs
   * nothing extra.** That moderator already has a handle by definition, and
   * this read would only confirm it. Once the claim succeeds, the queue
   * refetch clears the refusal and this read turns itself off again.
   *
   * `HandleGate` refetches this read before it calls `onClaimed`, so the page
   * briefly holds a handle while the FORBIDDEN still stands. That gap never
   * renders the refusal. The queue has never succeeded, so React Query puts
   * it back to `pending` with no error the moment `refetch` starts, and both
   * changes reach React in the same batched notification. The suite holds the
   * refetch open to keep it that way.
   */
  const forbidden = queue.error?.data?.code === "FORBIDDEN";
  const me = useQuery(
    trpc.community.profiles.me.queryOptions(undefined, {
      enabled: isHydrated && forbidden,
    }),
  );
  const viewerHandle: ViewerHandle =
    me.data === null
      ? "none"
      : me.data?.suspended === true
        ? "suspended"
        : me.data !== undefined
          ? "claimed"
          : me.isError || !forbidden
            ? "unknown"
            : "checking";

  const pages = queue.data?.pages;
  const view = queueViewState({
    status,
    error: queue.error?.message ?? null,
    errorCode: queue.error?.data?.code ?? null,
    viewerHandle,
    pages,
  });
  const banner = urgentBannerState({ pages, urgentOnly });
  const footer = listFooterState({
    isLoading: view.kind === "loading",
    isFetchingNextPage: queue.isFetchingNextPage,
    hasNextPage: view.kind === "reports" && view.hasMore,
    itemCount: view.kind === "reports" ? view.reports.length : 0,
    pagesLoaded: pages?.length ?? 0,
    // `null` although the query can fail, because on this page the failure is
    // `view`'s to report and it has already won: `queueViewState` discards
    // the loaded pages on any error, so there is never a list here for a
    // footer to sit under. That rule and `listFooterState`'s differ on
    // purpose — see either doc comment for which page gets which and why.
    error: null,
  });

  // The refusal worth showing on a card is every one but the conflict, which
  // is already said at the top of the page.
  const reviewing = review.variables?.reportId;
  const cardError =
    review.error && review.error.data?.code !== "CONFLICT"
      ? review.error.message
      : null;

  return (
    <div className="relative h-full w-full">
      <div className="font-lato h-full w-full overflow-auto p-10 text-gray-900">
        <div className="mx-auto max-w-2xl">
          <h1 className="font-montserrat mb-2 text-center text-3xl font-bold text-black">
            Community reports
          </h1>
          <p className="text-center text-sm text-gray-500">
            Newest first. Hide takes the post or reply down and resolves every
            other open report on it; Dismiss resolves only that report, and
            brings back content that reports hid automatically.
          </p>

          {/* "Filters", not "status": the row holds the three statuses and the
              urgency toggle, which is a different axis. */}
          <nav
            aria-label="Report filters"
            className="mt-4 flex flex-wrap items-center justify-center gap-1"
          >
            {STATUSES.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={status === option.value}
                onClick={() => showFilter({ status: option.value, urgentOnly })}
                className={`focus-visible:outline-northeastern-red rounded-full px-3 py-1 text-sm transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 ${
                  status === option.value
                    ? "text-northeastern-red bg-gray-100 font-bold"
                    : "text-gray-600 hover:text-gray-900"
                }`}
              >
                {option.label}
              </button>
            ))}

            {/* Beside the status tabs but not one of them, with a divider
                saying so: urgency and status are orthogonal filters, and a
                fourth tab in that row would read as a fourth status and imply
                that choosing it left the others behind. */}
            <span aria-hidden className="mx-2 h-4 w-px bg-gray-300" />
            <button
              type="button"
              aria-pressed={urgentOnly}
              onClick={() => showFilter({ status, urgentOnly: !urgentOnly })}
              className={`focus-visible:outline-northeastern-red rounded-full px-3 py-1 text-sm transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 ${
                urgentOnly
                  ? "text-northeastern-red bg-gray-100 font-bold"
                  : "text-gray-600 hover:text-gray-900"
              }`}
            >
              Urgent only
            </button>
          </nav>

          {banner.kind === "banner" ? (
            <p
              role="status"
              className="border-northeastern-red text-northeastern-red mt-4 rounded-md border bg-red-50 px-3 py-2 text-sm"
            >
              <strong className="font-montserrat font-bold">
                {banner.count === 1
                  ? "1 urgent report is open"
                  : `${banner.count} urgent reports are open`}
              </strong>{" "}
              — safety concerns do not sort to the top of this queue.{" "}
              <button
                type="button"
                // The banner's own target, not `urgentOnly` alone: it is shown
                // on the Hidden and Dismissed tabs too, and the count is of
                // open reports, so the action has to move both filters or it
                // lands the moderator on an empty resolved list.
                onClick={() => showFilter(banner.target)}
                className="focus-visible:outline-northeastern-red underline focus-visible:outline-2 focus-visible:outline-offset-2"
              >
                Show them
              </button>
              .
            </p>
          ) : null}

          {notice ? (
            <p
              role="status"
              className="mt-4 rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-700"
            >
              {notice}
            </p>
          ) : null}

          {/* Only where the page has loaded. The error state has its own
              "Try again", and while loading there is nothing to refresh. */}
          {view.kind === "reports" || view.kind === "empty" ? (
            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={refresh}
                aria-disabled={queue.isFetching}
                className={`focus-visible:outline-northeastern-red text-sm underline focus-visible:outline-2 focus-visible:outline-offset-2 ${
                  queue.isFetching
                    ? "cursor-wait text-gray-500"
                    : "text-gray-700 hover:text-gray-900"
                }`}
              >
                {queue.isFetching ? "Refreshing…" : "Refresh"}
              </button>
            </div>
          ) : null}

          {view.kind === "loading" ? (
            <p className="py-12 text-center text-sm text-gray-500">
              Loading reports…
            </p>
          ) : view.kind === "error" ? (
            // The rows are gone on purpose — see `queueViewState` — so the
            // way back has to be here. `refetch` re-runs every page already
            // held, so a failed "Load more" recovers to the queue as it was
            // rather than to page one.
            <div className="py-12 text-center">
              <ErrorNote>{view.message}</ErrorNote>
              <button
                type="button"
                onClick={() => {
                  // A failed handle read is what turned a FORBIDDEN into this
                  // error rather than the gate, so retrying the queue alone
                  // would land here again.
                  if (me.isError) void me.refetch();
                  void queue.refetch();
                }}
                className="focus-visible:outline-northeastern-red mt-3 text-sm text-gray-700 underline hover:text-gray-900 focus-visible:outline-2 focus-visible:outline-offset-2"
              >
                Try again
              </button>
            </div>
          ) : view.kind === "needsHandle" ? (
            // The tier needs a handle as well as an ADMIN or MANAGER
            // permission, and the refusal's "Try again" could never get past
            // that. So the claim is offered here, where the moderator already
            // is, rather than on a Community page they would have to find.
            <div className="mt-6">
              <p className="mb-4 max-w-prose text-sm text-gray-600">
                Moderating Community needs a Community handle, staff included.
                You only claim one once, and the queue loads as soon as you
                have.
              </p>
              <HandleGate
                reason="moderate reports"
                onClaimed={() => queue.refetch()}
              />
            </div>
          ) : view.kind === "suspended" ? (
            // The suspension is resolved before the platform permission, so
            // the refusal says "Only moderators can do that." to someone who
            // is one, and its "Try again" could never get past it. Nothing
            // here lifts it: a moderator cannot lift their own suspension.
            <SuspendedNotice member={me.data}>
              {
                "You can't review Community reports until another moderator lifts it."
              }
            </SuspendedNotice>
          ) : view.kind === "empty" ? (
            <EmptyState heading="Nothing here">
              {/* The filter has to be named in the empty copy, or an empty
                  urgent queue reads as an empty queue and a moderator goes
                  away believing there is no work. */}
              {urgentOnly
                ? view.status === "OPEN"
                  ? "No urgent reports are waiting. Other reports may still be open."
                  : "No urgent reports have been resolved this way."
                : view.status === "OPEN"
                  ? "No reports are waiting for review."
                  : "No reports have been resolved this way."}
            </EmptyState>
          ) : (
            <ul className="mt-2 divide-y divide-gray-200 border-t border-gray-200">
              {view.reports.map((report) => (
                <ReportCard
                  key={report.id}
                  report={report}
                  busy={review.isPending}
                  reviewingThis={review.isPending && reviewing === report.id}
                  error={reviewing === report.id ? cardError : null}
                  identity={identityPanelState({
                    reportId: report.id,
                    requestedReportId: identify.variables?.reportId,
                    isPending: identify.isPending,
                    result: identify.data,
                    error: identify.error?.message ?? null,
                  })}
                  onIdentify={() => identify.mutate({ reportId: report.id })}
                  suspension={suspensionPanelState({
                    reportId: report.id,
                    handle: report.reportedHandle,
                    outcomes: suspensions,
                    request: suspensionRequest,
                  })}
                  suspensionBusy={suspensionBusy}
                  onSuspension={(action) => changeSuspension(report.id, action)}
                  onReview={(action, note) => {
                    // The last outcome is about the last review. Left up, it
                    // would sit above this one's refusal, announcing something
                    // that is no longer the latest thing that happened.
                    setNotice(null);
                    review.mutate({
                      reportId: report.id,
                      action,
                      ...(note.length > 0 ? { note } : {}),
                    });
                  }}
                />
              ))}
            </ul>
          )}

          <ListFooter
            state={footer}
            onLoadMore={() => void queue.fetchNextPage()}
            endNote="That's every report."
          />
        </div>
      </div>
    </div>
  );
};

export default CommunityModeration;
