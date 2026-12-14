import type {
  QueuedReport,
  ReportQueuePage,
} from "../../server/community/moderation/public";
import { queueViewState, urgentBannerState } from "./moderationQueueView";

const report = (id: string): QueuedReport => ({
  id,
  targetType: "POST",
  targetId: `post-${id}`,
  reason: "SPAM",
  message: null,
  contentSnapshot: "a snapshot",
  status: "OPEN",
  reportedHandle: "Avery",
  dateCreated: new Date("2026-10-01T12:00:00Z"),
  urgent: false,
  postId: `post-${id}`,
  openReportCount: 1,
});

const page = (
  ids: string[],
  nextCursor: string | null,
  openUrgentCount: number | null = 0,
): ReportQueuePage => ({
  reports: ids.map(report),
  nextCursor,
  openUrgentCount,
});

/** Where the banner always points: the open urgent queue it counted. */
const OPEN_URGENT = { status: "OPEN" as const, urgentOnly: true };

const input = (
  overrides: Partial<Parameters<typeof queueViewState>[0]> = {},
) => ({
  status: "OPEN" as const,
  error: null,
  errorCode: null,
  viewerHandle: "unknown" as const,
  pages: undefined,
  ...overrides,
});

/** What `communityModeratorProcedure` says to an admin with no handle. */
const NO_HANDLE = "Claim a community handle before moderating.";

describe("queueViewState", () => {
  describe("a FORBIDDEN refusal (SCRUM-784)", () => {
    it("asks for a handle when the viewer has none, instead of a refusal they cannot retry", () => {
      expect(
        queueViewState(
          input({
            error: NO_HANDLE,
            errorCode: "FORBIDDEN",
            viewerHandle: "none",
          }),
        ),
      ).toEqual({ kind: "needsHandle" });
    });

    it("is still loading while it checks for a handle, so the dead end never flashes", () => {
      expect(
        queueViewState(
          input({
            error: NO_HANDLE,
            errorCode: "FORBIDDEN",
            viewerHandle: "checking",
          }),
        ),
      ).toEqual({ kind: "loading" });
    });

    it.each(["claimed", "unknown"] as const)(
      "keeps the refusal when the handle is %s, because a handle is then not the missing step",
      (viewerHandle) => {
        expect(
          queueViewState(
            input({
              error: "Only moderators can do that.",
              errorCode: "FORBIDDEN",
              viewerHandle,
            }),
          ),
        ).toEqual({ kind: "error", message: "Only moderators can do that." });
      },
    );

    it("names the suspension when the viewer's handle is suspended, instead of a refusal they cannot retry (SCRUM-845)", () => {
      expect(
        queueViewState(
          input({
            error: "Only moderators can do that.",
            errorCode: "FORBIDDEN",
            viewerHandle: "suspended",
          }),
        ),
      ).toEqual({ kind: "suspended" });
    });

    it("keeps any other refusal retryable for a suspended viewer", () => {
      // As for the handle gate: the code decides, so a transient failure is
      // not mistaken for the suspension.
      expect(
        queueViewState(
          input({
            error: "Something went wrong.",
            errorCode: "INTERNAL_SERVER_ERROR",
            viewerHandle: "suspended",
          }),
        ),
      ).toEqual({ kind: "error", message: "Something went wrong." });
    });

    it("never offers the handle gate for any other refusal, handle or not", () => {
      // The check is on the code, not the message: a transient failure must
      // stay retryable even for someone who has not claimed a handle.
      expect(
        queueViewState(
          input({
            error: "Something went wrong.",
            errorCode: "INTERNAL_SERVER_ERROR",
            viewerHandle: "none",
          }),
        ),
      ).toEqual({ kind: "error", message: "Something went wrong." });
    });
  });

  it("is loading, not empty, while no page has arrived", () => {
    // Pending, disabled and not yet started all leave the data undefined, and
    // none of them is an empty queue.
    expect(queueViewState(input())).toEqual({ kind: "loading" });
  });

  it("surfaces an error over a stale page", () => {
    // A refetch that fails leaves the last good page in the cache. Showing it
    // would present a queue the moderator has just been told they cannot load.
    const state = queueViewState(
      input({ error: "Not allowed", pages: [page(["a"], null)] }),
    );
    expect(state).toEqual({ kind: "error", message: "Not allowed" });
  });

  it("surfaces an error when the first fetch failed and no page ever arrived", () => {
    expect(queueViewState(input({ error: "Not allowed" }))).toEqual({
      kind: "error",
      message: "Not allowed",
    });
  });

  it.each(["OPEN", "DISMISSED"] as const)(
    "is empty when the pages hold no reports, and carries the %s status",
    (status) => {
      expect(
        queueViewState(input({ status, pages: [page([], null)] })),
      ).toEqual({
        kind: "empty",
        status,
      });
    },
  );

  it("flattens several pages in order", () => {
    const state = queueViewState(
      input({ pages: [page(["a", "b"], "c1"), page(["c"], null)] }),
    );
    expect(state.kind).toBe("reports");
    if (state.kind !== "reports") return;
    expect(state.reports.map((r) => r.id)).toEqual(["a", "b", "c"]);
  });

  it("lists a report once when two pages both carry it", () => {
    // A resolution between two page fetches shifts the keyset window, so an
    // overlap is possible; the same report twice would be two sets of buttons
    // for one decision.
    const state = queueViewState(
      input({ pages: [page(["a", "b"], "c1"), page(["b", "c"], null)] }),
    );
    expect(state.kind === "reports" && state.reports.map((r) => r.id)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it("reports hasMore from the last page's cursor, not the first's", () => {
    const first = queueViewState(input({ pages: [page(["a"], "c1")] }));
    expect(first).toMatchObject({ kind: "reports", hasMore: true });

    // The first page still carries a cursor; only the last one decides.
    const last = queueViewState(
      input({ pages: [page(["a"], "c1"), page(["b"], null)] }),
    );
    expect(last).toMatchObject({ kind: "reports", hasMore: false });
  });
});

describe("urgentBannerState", () => {
  it("says nothing before the first page has arrived", () => {
    expect(urgentBannerState({ pages: undefined, urgentOnly: false })).toEqual({
      kind: "none",
    });
  });

  it("says nothing when no urgent report is open", () => {
    expect(
      urgentBannerState({ pages: [page(["a"], null, 0)], urgentOnly: false }),
    ).toEqual({ kind: "none" });
  });

  it("announces the open urgent reports", () => {
    expect(
      urgentBannerState({ pages: [page(["a"], null, 2)], urgentOnly: false }),
    ).toEqual({ kind: "banner", count: 2, target: OPEN_URGENT });
  });

  /**
   * The banner's job is to point somewhere the moderator is not looking. On
   * the Urgent tab they are already there, and a banner counting the list
   * below it is noise that trains people to ignore the next one.
   */
  it("says nothing while the urgent filter is already on", () => {
    expect(
      urgentBannerState({ pages: [page(["a"], null, 2)], urgentOnly: true }),
    ).toEqual({ kind: "none" });
  });

  /**
   * The count belongs to the queue, not the page, and only a first page
   * carries it. Reading the last page would blank the banner on "Load more".
   */
  it("keeps the first page's count after a second page arrives without one", () => {
    expect(
      urgentBannerState({
        pages: [page(["a"], "c1", 3), page(["b"], null, null)],
        urgentOnly: false,
      }),
    ).toEqual({ kind: "banner", count: 3, target: OPEN_URGENT });
  });

  /**
   * A count is about open reports wherever the moderator is reading, which is
   * the whole reason it is not a count of this page.
   */
  it("announces open urgent reports while a resolved tab is being read", () => {
    expect(
      urgentBannerState({ pages: [page(["a"], null, 1)], urgentOnly: false }),
    ).toEqual({ kind: "banner", count: 1, target: OPEN_URGENT });
  });

  /**
   * **The target is carried with the count because the two must agree.** The
   * banner counts `OPEN` urgent reports from whichever tab is being read, so
   * an action that set only the urgency filter would leave a moderator on
   * `DISMISSED` reading "no urgent reports have been resolved this way" under
   * a banner that had just told them one was open — pointed at a safety
   * report and shown nothing. Naming the whole filter here is what stops the
   * page from applying half of it.
   */
  it("points at the open urgent queue, not the tab being read", () => {
    expect(
      urgentBannerState({ pages: [page(["a"], null, 1)], urgentOnly: false }),
    ).toMatchObject({ target: { status: "OPEN", urgentOnly: true } });
  });
});
