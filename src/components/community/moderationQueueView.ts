/**
 * View-state helper for the admin console's Community moderation queue — the
 * component SCRUM-766 adds as `src/components/Admin/CommunityModeration.tsx` —
 * and for nothing else: which of its states the queue shows, and whether to
 * announce open urgent reports.
 */
import type {
  QueuedReport,
  ReportQueuePage,
  ReportStatus,
} from "../../server/community/moderation/public";

/**
 * What the moderation queue page is showing.
 *
 * **Kept out of the page so the precedence is tested directly** — each
 * combination of error and pages goes straight into a plain function, with no
 * page rendered to reach it — and which of these four wins is exactly where a
 * queue page goes wrong.
 */
export type QueueViewState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "needsHandle" }
  | { kind: "suspended" }
  | { kind: "empty"; status: ReportStatus }
  | { kind: "reports"; reports: QueuedReport[]; hasMore: boolean };

/**
 * Whether the viewer has a Community handle, as far as the page knows.
 *
 * `"suspended"` is a handle a moderator has suspended (SCRUM-845), which the
 * moderator tier refuses whatever the viewer's platform permission.
 * `"checking"` is a read in flight. `"unknown"` means the page has no answer,
 * either because it never asked or because the read failed. The page asks only
 * after a `FORBIDDEN`, and nothing else depends on the answer.
 */
export type ViewerHandle =
  "claimed" | "suspended" | "none" | "checking" | "unknown";

/**
 * Reads the paged queue as one of the four states.
 *
 * **An error wins over a page.** A refetch that fails leaves the last good
 * page in the cache, and showing it would put a queue on screen that the
 * moderator has just been told they cannot load — with live Hide buttons on it.
 * **So the error state has to carry its own way back.** A failed "Load more"
 * replaces the whole loaded queue with the one error line and takes the Load
 * more control with it. `CommunityModeration` therefore puts "Try again" on
 * the error, which refetches every page already held, so recovering does not
 * mean switching the status tab and starting the queue again from page one.
 *
 * **Loading is no page and no error.** React Query leaves the data undefined
 * until the first successful fetch — pending, disabled, or failed alike — and
 * a failed first fetch is the error branch above, so what is left is a query
 * that has not answered yet. There is no separate flag to consult, and a
 * refetch in flight over pages already held is not a reason to blank the list:
 * after the last open report is resolved the queue is refetched, and
 * "Loading…" over a queue already known to be empty would read as it
 * refilling. A disabled query therefore never reads as empty.
 *
 * **Reports are listed once each.** Resolving a report between two page
 * fetches shifts the keyset window, so a report can close one page and open
 * the next; it would otherwise appear twice, with two sets of buttons for one
 * decision.
 *
 * **`hasMore` follows the last page's cursor.** The first page's cursor is
 * still set once a second page has been fetched.
 *
 * **A `FORBIDDEN` from someone with no handle is a step, not an error**
 * (SCRUM-784). The moderator tier needs a handle as well as an ADMIN or
 * MANAGER permission. So a staff member who has never claimed one is refused
 * with "Claim a community handle before moderating.", and "Try again" cannot
 * get past that refusal. That case becomes `needsHandle`, and the page puts
 * the handle gate where the refusal would have been. The test is the code plus
 * the viewer's handle, never the message text: the server's wording can change
 * without anyone remembering this page matches it. A `FORBIDDEN` for someone
 * who *has* a handle stays an error, because a handle is not their missing
 * step. While the handle read is in flight the state is `loading`, so the dead
 * end does not flash on screen before the gate replaces it.
 *
 * **A `FORBIDDEN` for a suspended viewer is the suspension** (SCRUM-845). The
 * actor is resolved as suspended before its permission is looked at, so a
 * suspended staff member is refused as "Only moderators can do that." and
 * "Try again" cannot get past it either. That case becomes `suspended`, on the
 * same terms as `needsHandle`: the code and the viewer, never the message.
 */
export const queueViewState = ({
  status,
  error,
  errorCode,
  viewerHandle,
  pages,
}: {
  status: ReportStatus;
  error: string | null;
  /** The tRPC code of `error`, when there is one. */
  errorCode: string | null;
  viewerHandle: ViewerHandle;
  pages: ReportQueuePage[] | undefined;
}): QueueViewState => {
  if (error !== null && errorCode === "FORBIDDEN") {
    if (viewerHandle === "none") return { kind: "needsHandle" };
    if (viewerHandle === "suspended") return { kind: "suspended" };
    if (viewerHandle === "checking") return { kind: "loading" };
  }
  if (error !== null) return { kind: "error", message: error };
  if (pages === undefined) return { kind: "loading" };

  const seen = new Set<string>();
  const reports = pages
    .flatMap((page) => page.reports)
    .filter((report) => {
      if (seen.has(report.id)) return false;
      seen.add(report.id);
      return true;
    });

  if (reports.length === 0) return { kind: "empty", status };
  return {
    kind: "reports",
    reports,
    hasMore: pages[pages.length - 1]?.nextCursor != null,
  };
};

/** The pair of filters the queue is read through. */
export type QueueFilter = { status: ReportStatus; urgentOnly: boolean };

/** Whether the page is announcing open urgent reports, how many, and where. */
export type UrgentBannerState =
  { kind: "none" } | { kind: "banner"; count: number; target: QueueFilter };

/**
 * The filter the banner counted, and therefore the only one its action may
 * select.
 *
 * **Both halves, because the count is of `OPEN` urgent reports and the banner
 * is shown on every status tab.** An action that set urgency alone would leave
 * a moderator reading `DISMISSED` on an empty list — "no urgent reports have
 * been resolved this way" — directly under a banner that had just told them
 * one was open, with the banner then gone because the urgency filter silenced
 * it. Pointed at a safety report and shown nothing is the one outcome this
 * whole feature exists to prevent.
 */
const OPEN_URGENT: QueueFilter = { status: "OPEN", urgentOnly: true };

/**
 * Whether to tell the moderator that urgent reports are open.
 *
 * **It reads the first page, where `queueViewState` reads the last.** The two
 * numbers answer different questions: `hasMore` is about the paging window, so
 * only the newest page can say; `openUrgentCount` is about the whole open
 * queue, which the server counts once and then returns `null` for on every
 * cursored page. Reading the last page here would blank the banner the moment
 * somebody pressed "Load more".
 *
 * **Silent on the Urgent tab.** The banner exists to point at something the
 * moderator is not currently looking at; sitting above the very list it counts,
 * it is noise, and a banner people learn to skip is worse than none when the
 * next one matters.
 *
 * **Silent at zero, and silent before any page has arrived.** An absent count
 * is "not known yet", never "none" — see `ReportQueuePage` — so neither is
 * announced as good news.
 *
 * **It does not depend on the status tab.** A moderator reading Hidden or
 * Dismissed is exactly who this is for: the count is of what is still open,
 * wherever they happen to be reading.
 *
 * **Which is why the banner carries its `target`.** Announcing a count from a
 * tab that does not contain it means the action has to move the moderator
 * across both filters, and `OPEN_URGENT` above says so once rather than
 * leaving the page to remember it at the call site.
 */
export const urgentBannerState = ({
  pages,
  urgentOnly,
}: {
  pages: ReportQueuePage[] | undefined;
  urgentOnly: boolean;
}): UrgentBannerState => {
  if (urgentOnly) return { kind: "none" };

  const count = pages?.[0]?.openUrgentCount ?? 0;
  return count > 0
    ? { kind: "banner", count, target: OPEN_URGENT }
    : { kind: "none" };
};
