import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import CommunityModeration from "./CommunityModeration";
import { resetTrpcSpies, trpcSpies } from "../../testing/trpcHarness";
import {
  UNKNOWN_REPORTED_HANDLE,
  type QueuedReport,
  type ReportQueuePage,
} from "../../server/community/moderation/public";

/**
 * The admin console's Community moderation queue (SCRUM-766), on a real React
 * Query client through `buildTrpcMock`.
 *
 * The component invalidates through TanStack's own `QueryClient`, which the
 * harness does not intercept, so "the queue is invalidated afterwards" is
 * proven by the queue's `queryFn` running again, not by a call being recorded.
 * That also pins the filter: the queue is an infinite query, and a
 * `queryFilter()` would carry `type: "query"` and never match it.
 */

const queueFn = jest.fn();
const reviewFn = jest.fn();
const identifyFn = jest.fn();
const suspendFn = jest.fn();
const unsuspendFn = jest.fn();
const meFn = jest.fn();
const claimFn = jest.fn();

jest.mock("../../utils/trpc", () =>
  require("../../testing/trpcHarness").buildTrpcMock({
    "community.moderation.queue": {
      infiniteQuery: (input: unknown, context: unknown) =>
        queueFn(input, context),
    },
    // `invalidate` is live, and scoped to this read alone, because
    // `HandleGate` awaits it before `onClaimed`. An inert spy would leave the
    // handle unread, and the page would never hold a handle and the old
    // FORBIDDEN together, which is the state the claim test inspects.
    //
    // **The key is tRPC's real one**, `[["community","profiles","me"]]`, which
    // is what `HandleGate`'s classic `utils.community.profiles.me.invalidate()`
    // builds in the app, and what this page's migrated `me` read caches under.
    // The harness keeps the two shapes' keys apart, so naming its classic key
    // here would reach nothing. The override goes when `HandleGate` moves.
    "community.profiles.me": {
      query: () => meFn(),
      invalidate: (queryClient: QueryClient) =>
        queryClient.invalidateQueries({
          queryKey: [["community", "profiles", "me"]],
        }),
    },
    "community.profiles.create": {
      mutation: (variables: unknown) => claimFn(variables),
    },
    "community.moderation.review": {
      mutation: (variables: unknown) => reviewFn(variables),
    },
    "community.moderation.identify": {
      mutation: (variables: unknown) => identifyFn(variables),
    },
    "community.moderation.suspend": {
      mutation: (variables: unknown) => suspendFn(variables),
    },
    "community.moderation.unsuspend": {
      mutation: (variables: unknown) => unsuspendFn(variables),
    },
  }),
);

const renderQueue = () =>
  render(<CommunityModeration />, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: {
              queries: { retry: false },
              mutations: { retry: false },
            },
          })
        }
      >
        {children}
      </QueryClientProvider>
    ),
  });

const report = (overrides: Partial<QueuedReport> = {}): QueuedReport => ({
  id: "report-1",
  targetType: "POST",
  targetId: "post-1",
  reason: "SPAM",
  message: null,
  contentSnapshot: "Buy cheap parking passes",
  status: "OPEN",
  reportedHandle: "QuietOtter",
  dateCreated: new Date("2026-11-20T15:00:00Z"),
  urgent: false,
  postId: "post-1",
  openReportCount: 1,
  ...overrides,
});

const page = (
  reports: QueuedReport[],
  nextCursor: string | null = null,
  openUrgentCount: number | null = 0,
): ReportQueuePage => ({ reports, nextCursor, openUrgentCount });

/** The card for one reported handle. Handles are unique in every fixture. */
const cardFor = (handle: string) => {
  const card = screen
    .getAllByRole("listitem")
    .find((item) => within(item).queryByRole("link", { name: handle }));
  if (!card) throw new Error(`No report card for ${handle}`);
  return card;
};

/**
 * Hide, then "Yes, hide": the two deliberate presses a hide takes (SCRUM-796).
 * The confirm replaces the card's buttons, so the second lookup is scoped to
 * the same card after the first press.
 */
const hideThrough = async (
  user: ReturnType<typeof userEvent.setup>,
  card: HTMLElement,
) => {
  await user.click(within(card).getByRole("button", { name: "Hide" }));
  await user.click(within(card).getByRole("button", { name: "Yes, hide" }));
};

/** Lets a mutation React Query would start off a microtask actually start. */
const drain = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

/** A tRPC-shaped failure, as the client hands it to `onError`. */
const trpcError = (code: string, message: string) =>
  Object.assign(new Error(message), { data: { code } });

beforeEach(() => {
  queueFn.mockReset();
  reviewFn.mockReset();
  identifyFn.mockReset();
  suspendFn.mockReset();
  unsuspendFn.mockReset();
  meFn.mockReset();
  claimFn.mockReset();
  resetTrpcSpies();
});

/** What `communityModeratorProcedure` tells staff who have no handle. */
const NO_HANDLE = "Claim a community handle before moderating.";

describe("CommunityModeration", () => {
  it("renders nothing that identifies a reporter, though the reported handle is shown", async () => {
    // Values a careless server change could put on the wire beside the
    // published shape. `QueuedReport` has no field for any of them; the point
    // is that a card spreading or iterating the row could still render one.
    const REPORTER_ID = "reporter-id-planted-5c1e";
    const REPORTER_HANDLE = "PlantedReporterHandle";
    const REPORTER_EMAIL = "planted.reporter@northeastern.edu";
    const leaky = {
      ...report({ message: "They keep posting this." }),
      reporterId: REPORTER_ID,
      reporterHandle: REPORTER_HANDLE,
      reporter: {
        id: REPORTER_ID,
        handle: REPORTER_HANDLE,
        email: REPORTER_EMAIL,
      },
    } as unknown as QueuedReport;
    queueFn.mockResolvedValue(page([leaky]));

    const { container } = renderQueue();

    // Positive controls, so the absence checks below cannot pass on an empty
    // page: the reported handle is in the text, and in an attribute (the
    // profile link's href), which is what the attribute scan reads.
    expect(
      await screen.findByRole("link", { name: "QuietOtter" }),
    ).toBeVisible();
    expect(screen.getByText("They keep posting this.")).toBeVisible();

    const attributeValues = Array.from(container.querySelectorAll("*")).flatMap(
      (element) => Array.from(element.attributes).map((attr) => attr.value),
    );
    expect(attributeValues.some((value) => value.includes("QuietOtter"))).toBe(
      true,
    );

    for (const planted of [REPORTER_ID, REPORTER_HANDLE, REPORTER_EMAIL]) {
      expect(container.textContent).not.toContain(planted);
      expect(
        attributeValues.filter((value) => value.includes(planted)),
      ).toEqual([]);
    }
  });

  it("hides one report and dismisses another, refetching the queue after each", async () => {
    queueFn.mockResolvedValue(
      page([
        report({ id: "report-hide", reportedHandle: "LoudHeron" }),
        report({ id: "report-dismiss", reportedHandle: "CalmFinch" }),
      ]),
    );
    reviewFn.mockImplementation(
      async (input: { reportId: string; action: string }) => ({
        reportId: input.reportId,
        status: input.action === "HIDE" ? "REVIEWED" : "DISMISSED",
        targetHidden: input.action === "HIDE",
        targetRestored: false,
      }),
    );
    const user = userEvent.setup();

    renderQueue();
    await screen.findByRole("link", { name: "LoudHeron" });
    expect(queueFn).toHaveBeenCalledTimes(1);

    await hideThrough(user, cardFor("LoudHeron"));

    expect(
      await screen.findByText(
        "Hidden. Every other open report on it is resolved too.",
      ),
    ).toBeVisible();
    expect(reviewFn).toHaveBeenCalledTimes(1);
    expect(reviewFn).toHaveBeenLastCalledWith({
      reportId: "report-hide",
      action: "HIDE",
    });
    await waitFor(() => expect(queueFn).toHaveBeenCalledTimes(2));

    // A note is trimmed and sent with the decision it was written for.
    const dismissCard = cardFor("CalmFinch");
    await user.type(
      within(dismissCard).getByLabelText(
        "Note (optional, kept with the review)",
      ),
      "  Not spam, a real question.  ",
    );
    await user.click(
      within(dismissCard).getByRole("button", { name: "Dismiss" }),
    );

    expect(await screen.findByText("Report dismissed.")).toBeVisible();
    expect(reviewFn).toHaveBeenCalledTimes(2);
    expect(reviewFn).toHaveBeenLastCalledWith({
      reportId: "report-dismiss",
      action: "DISMISS",
      note: "Not spam, a real question.",
    });
    await waitFor(() => expect(queueFn).toHaveBeenCalledTimes(3));
  });

  it("says a CONFLICT in plain words, not the transport's message, and refetches", async () => {
    const RAW = "Report report-1 is not OPEN (status=REVIEWED)";
    queueFn.mockResolvedValue(page([report()]));
    reviewFn.mockRejectedValue(trpcError("CONFLICT", RAW));
    const user = userEvent.setup();

    renderQueue();
    await screen.findByRole("link", { name: "QuietOtter" });
    expect(queueFn).toHaveBeenCalledTimes(1);

    await hideThrough(user, cardFor("QuietOtter"));

    expect(
      await screen.findByText("Someone else reviewed this report."),
    ).toBeVisible();
    expect(screen.queryByText(RAW)).not.toBeInTheDocument();
    // Not an error: nothing on the page is announced as one.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await waitFor(() => expect(queueFn).toHaveBeenCalledTimes(2));
  });

  it("shows any other review refusal on the card it was about", async () => {
    queueFn.mockResolvedValue(
      page([
        report({ id: "report-a", reportedHandle: "LoudHeron" }),
        report({ id: "report-b", reportedHandle: "CalmFinch" }),
      ]),
    );
    reviewFn.mockRejectedValue(
      trpcError("FORBIDDEN", "Only moderators can review reports."),
    );
    const user = userEvent.setup();

    renderQueue();
    await screen.findByRole("link", { name: "LoudHeron" });

    await hideThrough(user, cardFor("CalmFinch"));

    expect(
      await within(cardFor("CalmFinch")).findByRole("alert"),
    ).toHaveTextContent("Only moderators can review reports.");
    expect(
      within(cardFor("LoudHeron")).queryByRole("alert"),
    ).not.toBeInTheDocument();
  });

  it("identifies only on request, one card at a time, and shows the answer on that card alone", async () => {
    queueFn.mockResolvedValue(
      page([
        report({ id: "report-a", reportedHandle: "LoudHeron" }),
        report({ id: "report-b", reportedHandle: "CalmFinch" }),
      ]),
    );
    identifyFn.mockImplementation(async (input: { reportId: string }) => ({
      reportId: input.reportId,
      account: {
        userId: "user-9",
        name: "Jordan Example",
        email: "jordan.example@northeastern.edu",
      },
    }));
    const user = userEvent.setup();

    renderQueue();
    await screen.findByRole("link", { name: "LoudHeron" });
    await drain();

    // Unmasking writes audit rows, so rendering the queue must not do it.
    expect(
      trpcSpies("community.moderation.identify").mutationFn,
    ).not.toHaveBeenCalled();

    await user.click(
      within(cardFor("CalmFinch")).getByRole("button", {
        name: "Identify CalmFinch",
      }),
    );

    expect(
      await within(cardFor("CalmFinch")).findByText(
        "CalmFinch is Jordan Example",
      ),
    ).toBeVisible();
    expect(identifyFn).toHaveBeenCalledTimes(1);
    expect(identifyFn).toHaveBeenCalledWith({ reportId: "report-b" });

    const other = cardFor("LoudHeron");
    expect(within(other).queryByText(/Jordan Example/)).not.toBeInTheDocument();
    expect(
      within(other).getByRole("button", { name: "Identify LoudHeron" }),
    ).toBeVisible();
  });

  it("announces open urgent reports, badges them, and filters to them", async () => {
    queueFn.mockImplementation(
      async (input: { status: string; urgentOnly: boolean }) =>
        input.urgentOnly
          ? page(
              [
                report({
                  id: "report-urgent",
                  reason: "SAFETY_CONCERN",
                  urgent: true,
                  reportedHandle: "SharpKestrel",
                }),
              ],
              null,
              2,
            )
          : page(
              [
                report({
                  id: "report-urgent",
                  reason: "SAFETY_CONCERN",
                  urgent: true,
                  reportedHandle: "SharpKestrel",
                }),
                report({ id: "report-spam", reportedHandle: "QuietOtter" }),
              ],
              null,
              2,
            ),
    );
    const user = userEvent.setup();

    renderQueue();
    await screen.findByRole("link", { name: "SharpKestrel" });

    expect(screen.getByText("2 urgent reports are open")).toBeVisible();
    expect(within(cardFor("SharpKestrel")).getByText("Urgent")).toBeVisible();
    expect(
      within(cardFor("SharpKestrel")).getByText("Safety concern"),
    ).toBeVisible();
    expect(
      within(cardFor("QuietOtter")).queryByText("Urgent"),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Urgent only" }));

    await waitFor(() =>
      expect(screen.queryByRole("link", { name: "QuietOtter" })).toBeNull(),
    );
    expect(queueFn).toHaveBeenLastCalledWith(
      { status: "OPEN", urgentOnly: true },
      expect.anything(),
    );
    expect(screen.getByRole("button", { name: "Urgent only" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    // Silent on the list it counts.
    expect(
      screen.queryByText("2 urgent reports are open"),
    ).not.toBeInTheDocument();
  });

  it("moves both filters when the banner is followed from a resolved tab", async () => {
    queueFn.mockImplementation(
      async (input: { status: string; urgentOnly: boolean }) =>
        input.status === "DISMISSED"
          ? page([], null, 1)
          : page(
              [
                report({
                  id: "report-urgent",
                  reason: "SAFETY_CONCERN",
                  urgent: true,
                  reportedHandle: "SharpKestrel",
                }),
              ],
              null,
              1,
            ),
    );
    const user = userEvent.setup();

    renderQueue();
    await screen.findByRole("link", { name: "SharpKestrel" });

    await user.click(screen.getByRole("button", { name: "Dismissed" }));
    expect(
      await screen.findByText("No reports have been resolved this way."),
    ).toBeVisible();
    expect(screen.getByText("1 urgent report is open")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Show them" }));

    expect(
      await screen.findByRole("link", { name: "SharpKestrel" }),
    ).toBeVisible();
    expect(queueFn).toHaveBeenLastCalledWith(
      { status: "OPEN", urgentOnly: true },
      expect.anything(),
    );
  });

  it("replaces the queue on a failed page, and Try again brings back the pages already held", async () => {
    queueFn.mockResolvedValueOnce(
      page([report({ id: "report-1", reportedHandle: "LoudHeron" })], "c1"),
    );
    const user = userEvent.setup();

    renderQueue();
    await screen.findByRole("link", { name: "LoudHeron" });

    queueFn.mockRejectedValueOnce(
      trpcError("INTERNAL_SERVER_ERROR", "The queue could not be loaded."),
    );
    await user.click(screen.getByRole("button", { name: "Load more" }));

    // No live Hide button may sit under a failure to load the queue.
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The queue could not be loaded.",
    );
    expect(screen.queryByRole("button", { name: "Hide" })).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeVisible();
    // The error state's way back is "Try again"; Refresh is for a loaded page.
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();

    queueFn.mockResolvedValueOnce(
      page([report({ id: "report-1", reportedHandle: "LoudHeron" })], "c1"),
    );
    await user.click(screen.getByRole("button", { name: "Try again" }));

    expect(
      await screen.findByRole("link", { name: "LoudHeron" }),
    ).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Load more" })).toBeVisible();
    // Refetched from the first page, not from the cursor that failed.
    expect(queueFn.mock.calls.at(-1)?.[1]).toMatchObject({
      pageParam: undefined,
    });
  });

  describe("staff with no Community handle (SCRUM-784)", () => {
    it("offers the handle claim in place of a refusal it cannot retry, then loads the queue", async () => {
      queueFn.mockRejectedValueOnce(trpcError("FORBIDDEN", NO_HANDLE));
      meFn
        .mockResolvedValueOnce(null)
        .mockResolvedValue({ handle: "desk_heron", memberSince: "2026-12" });
      claimFn.mockResolvedValue({
        handle: "desk_heron",
        memberSince: "2026-12",
      });
      const user = userEvent.setup();

      renderQueue();

      expect(
        await screen.findByRole("heading", {
          name: "Choose a handle to moderate reports",
        }),
      ).toBeVisible();
      // The dead end the gate replaces: the refusal and its "Try again".
      expect(screen.queryByText(NO_HANDLE)).toBeNull();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();

      // Held open, so the page can be inspected once the handle read has its
      // answer and the queue does not yet have its own.
      let answerQueue: (value: ReportQueuePage) => void = () => undefined;
      queueFn.mockImplementationOnce(
        () =>
          new Promise<ReportQueuePage>((resolve) => {
            answerQueue = resolve;
          }),
      );

      await user.type(
        screen.getByRole("textbox", { name: "Handle" }),
        "desk_heron",
      );
      await user.click(screen.getByRole("button", { name: "Claim handle" }));

      await waitFor(() => expect(queueFn).toHaveBeenCalledTimes(2));
      expect(claimFn).toHaveBeenCalledWith({ handle: "desk_heron" });
      expect(meFn).toHaveBeenCalledTimes(2);
      // The handle is in hand and the queue has not answered yet. The refusal
      // must not come back here, even for one round trip.
      expect(screen.getByText("Loading reports…")).toBeVisible();
      expect(screen.queryByText(NO_HANDLE)).toBeNull();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();

      await act(async () => {
        answerQueue(page([report()]));
      });

      expect(
        await screen.findByRole("link", { name: "QuietOtter" }),
      ).toBeVisible();
      expect(
        screen.queryByRole("heading", {
          name: "Choose a handle to moderate reports",
        }),
      ).toBeNull();
    });

    it("never reads the viewer's handle when the queue loads", async () => {
      queueFn.mockResolvedValue(page([report()]));

      renderQueue();
      await screen.findByRole("link", { name: "QuietOtter" });

      // A moderator who can see the queue has a handle by definition.
      expect(trpcSpies("community.profiles.me").queryFn).not.toHaveBeenCalled();
    });

    it("keeps the refusal for a FORBIDDEN that a handle would not fix", async () => {
      queueFn.mockRejectedValue(
        trpcError("FORBIDDEN", "Only moderators can do that."),
      );
      meFn.mockResolvedValue({ handle: "desk_heron", memberSince: "2026-12" });

      renderQueue();

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Only moderators can do that.",
      );
      expect(
        screen.queryByRole("heading", {
          name: "Choose a handle to moderate reports",
        }),
      ).toBeNull();
    });
  });

  describe("a suspended staff member (SCRUM-845)", () => {
    /** What `communityModeratorProcedure` says to a suspended moderator. */
    const NOT_MODERATOR = "Only moderators can do that.";

    it("is told the Community account is suspended, not offered a retry that cannot succeed", async () => {
      queueFn.mockRejectedValue(trpcError("FORBIDDEN", NOT_MODERATOR));
      meFn.mockResolvedValue({
        handle: "desk_heron",
        memberSince: "2026-12",
        suspended: true,
      });

      renderQueue();

      expect(
        await screen.findByText("Your community account is suspended."),
      ).toBeVisible();
      expect(
        screen.getByText(
          "You can't review Community reports until another moderator lifts it.",
        ),
      ).toBeVisible();
      expect(screen.queryByText(NOT_MODERATOR)).toBeNull();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      // They have a handle, so the claim is not their missing step either.
      expect(
        screen.queryByRole("heading", {
          name: "Choose a handle to moderate reports",
        }),
      ).toBeNull();
    });
  });

  describe("the hide confirm, Refresh and the card's link (SCRUM-796)", () => {
    const hidden = async (input: { reportId: string }) => ({
      reportId: input.reportId,
      status: "REVIEWED",
      targetHidden: true,
      targetRestored: false,
    });

    it("hides nothing on the first press, and backs out from the confirm to Hide", async () => {
      queueFn.mockResolvedValue(page([report({ openReportCount: 3 })]));
      reviewFn.mockImplementation(hidden);
      const user = userEvent.setup();

      renderQueue();
      await screen.findByRole("link", { name: "QuietOtter" });
      const card = cardFor("QuietOtter");

      await user.click(within(card).getByRole("button", { name: "Hide" }));
      await drain();

      expect(reviewFn).not.toHaveBeenCalled();
      // The question says what the hide sweeps, so the count is not a surprise
      // after the fact.
      expect(
        within(card).getByText(
          "Hide this post and resolve 2 other open reports on it?",
        ),
      ).toBeVisible();
      // Dismiss is out of reach while the question is open, so a hide cannot
      // be half-answered with the other decision.
      expect(
        within(card).queryByRole("button", { name: "Dismiss" }),
      ).toBeNull();
      // The safe answer has focus, not the destructive one.
      expect(
        within(card).getByRole("button", { name: "Keep it" }),
      ).toHaveFocus();

      await user.click(within(card).getByRole("button", { name: "Keep it" }));

      expect(within(card).getByRole("button", { name: "Hide" })).toHaveFocus();
      expect(
        within(card).getByRole("button", { name: "Dismiss" }),
      ).toBeVisible();
      expect(reviewFn).not.toHaveBeenCalled();
    });

    it("does not hide when the key that opened the confirm is pressed again", async () => {
      queueFn.mockResolvedValue(page([report()]));
      reviewFn.mockImplementation(hidden);
      const user = userEvent.setup();

      renderQueue();
      await screen.findByRole("link", { name: "QuietOtter" });
      const card = cardFor("QuietOtter");

      within(card).getByRole("button", { name: "Hide" }).focus();
      await user.keyboard("{Enter}");
      await user.keyboard("{Enter}");
      await drain();

      // The second Enter landed on "Keep it" and backed out.
      expect(reviewFn).not.toHaveBeenCalled();
      expect(within(card).getByRole("button", { name: "Hide" })).toHaveFocus();
    });

    it("hides on the second deliberate press, with the note, and asks only about this post", async () => {
      queueFn.mockResolvedValue(page([report()]));
      reviewFn.mockImplementation(hidden);
      const user = userEvent.setup();

      renderQueue();
      await screen.findByRole("link", { name: "QuietOtter" });
      const card = cardFor("QuietOtter");

      await user.type(
        within(card).getByRole("textbox", { name: /Note/ }),
        "  repeat spam  ",
      );
      await user.click(within(card).getByRole("button", { name: "Hide" }));
      // One open report is this one, so there is nothing else to sweep.
      expect(within(card).getByText("Hide this post?")).toBeVisible();
      await user.click(within(card).getByRole("button", { name: "Yes, hide" }));

      await waitFor(() => expect(reviewFn).toHaveBeenCalledTimes(1));
      expect(reviewFn).toHaveBeenLastCalledWith({
        reportId: "report-1",
        action: "HIDE",
        note: "repeat spam",
      });
    });

    it("keeps Refresh on a loaded queue, and shows reports filed since", async () => {
      queueFn.mockResolvedValueOnce(
        page([report({ id: "report-old", reportedHandle: "QuietOtter" })]),
      );
      const user = userEvent.setup();

      renderQueue();
      await screen.findByRole("link", { name: "QuietOtter" });
      expect(queueFn).toHaveBeenCalledTimes(1);

      queueFn.mockResolvedValueOnce(
        page(
          [
            report({
              id: "report-new",
              reportedHandle: "UrgentHeron",
              reason: "SAFETY_CONCERN",
              urgent: true,
            }),
            report({ id: "report-old", reportedHandle: "QuietOtter" }),
          ],
          null,
          1,
        ),
      );
      await user.click(screen.getByRole("button", { name: "Refresh" }));

      expect(
        await screen.findByRole("link", { name: "UrgentHeron" }),
      ).toBeVisible();
      expect(queueFn).toHaveBeenCalledTimes(2);
      // Same filters, so the same query: a refetch, not a new one.
      expect(queueFn.mock.calls[1]?.[0]).toEqual(queueFn.mock.calls[0]?.[0]);
      // Focus stays on Refresh through the read, as it does for every
      // pending control in Community.
      expect(screen.getByRole("button", { name: "Refresh" })).toHaveFocus();
    });

    it("offers Refresh on an empty queue too, which is where new reports are most missed", async () => {
      queueFn.mockResolvedValueOnce(page([]));
      const user = userEvent.setup();

      renderQueue();
      expect(await screen.findByText("Nothing here")).toBeVisible();

      queueFn.mockResolvedValueOnce(page([report()]));
      await user.click(screen.getByRole("button", { name: "Refresh" }));

      expect(
        await screen.findByRole("link", { name: "QuietOtter" }),
      ).toBeVisible();
    });

    it("refuses a second Refresh while the first is still reading", async () => {
      queueFn.mockResolvedValueOnce(page([report()]));
      const user = userEvent.setup();

      renderQueue();
      await screen.findByRole("link", { name: "QuietOtter" });

      let answer: (value: ReportQueuePage) => void = () => undefined;
      queueFn.mockImplementationOnce(
        () =>
          new Promise<ReportQueuePage>((resolve) => {
            answer = resolve;
          }),
      );
      await user.click(screen.getByRole("button", { name: "Refresh" }));
      const pending = await screen.findByRole("button", {
        name: "Refreshing…",
      });
      expect(pending).toHaveAttribute("aria-disabled", "true");
      await user.click(pending);
      expect(queueFn).toHaveBeenCalledTimes(2);

      await act(async () => answer(page([report()])));
      expect(
        await screen.findByRole("button", { name: "Refresh" }),
      ).toBeVisible();
    });

    it("shows a report on a user with no profile as plain text, not a profile link", async () => {
      queueFn.mockResolvedValue(
        page([
          report({ id: "report-known", reportedHandle: "LoudHeron" }),
          report({
            id: "report-orphan",
            reportedHandle: UNKNOWN_REPORTED_HANDLE,
          }),
        ]),
      );

      renderQueue();
      // Positive control: a real handle is still a link to its profile.
      expect(
        await screen.findByRole("link", { name: "LoudHeron" }),
      ).toHaveAttribute("href", "/community/u/LoudHeron");

      // SCRUM-799: the fallback names nobody, so it must not send a moderator
      // to `/community/u/unknown` looking for someone.
      const orphan = screen
        .getAllByRole("listitem")
        .find((item) =>
          within(item).queryByText(new RegExp(`by ${UNKNOWN_REPORTED_HANDLE}`)),
        );
      expect(orphan).toBeDefined();
      expect(
        within(orphan!).queryByRole("link", { name: UNKNOWN_REPORTED_HANDLE }),
      ).toBeNull();
      expect(
        Array.from(orphan!.querySelectorAll("a")).map((a) =>
          a.getAttribute("href"),
        ),
      ).not.toContain(`/community/u/${UNKNOWN_REPORTED_HANDLE}`);
    });

    it("links each card to the thread its target is in, and says how many reports are open on it", async () => {
      queueFn.mockResolvedValue(
        page([
          report({
            id: "report-post",
            reportedHandle: "LoudHeron",
            targetType: "POST",
            targetId: "post-7",
            postId: "post-7",
            openReportCount: 1,
          }),
          report({
            id: "report-reply",
            reportedHandle: "CalmFinch",
            targetType: "COMMENT",
            targetId: "comment-9",
            postId: "post-3",
            openReportCount: 4,
          }),
          report({
            id: "report-lost",
            reportedHandle: "LostWren",
            targetType: "COMMENT",
            targetId: "comment-gone",
            postId: null,
            openReportCount: 0,
            status: "DISMISSED",
          }),
        ]),
      );

      renderQueue();
      await screen.findByRole("link", { name: "LoudHeron" });

      const postLink = within(cardFor("LoudHeron")).getByRole("link", {
        name: /View post/,
      });
      // The moderator view, not the student thread page, which refuses a
      // hidden post and drops a hidden reply (SCRUM-819).
      expect(postLink).toHaveAttribute("href", "/community/moderate/post-7");
      // A new tab, said out loud, so the queue the moderator is working
      // through survives the look.
      expect(postLink).toHaveAttribute("target", "_blank");
      expect(postLink).toHaveAccessibleName("View post (opens in a new tab)");
      expect(
        within(cardFor("LoudHeron")).getByText("1 open report on this post"),
      ).toBeVisible();

      // A reply links to its parent's thread, not to its own id.
      expect(
        within(cardFor("CalmFinch")).getByRole("link", { name: /View thread/ }),
      ).toHaveAttribute("href", "/community/moderate/post-3");
      expect(
        within(cardFor("CalmFinch")).getByText("4 open reports on this reply"),
      ).toBeVisible();

      // Nowhere to send the moderator, and nothing open: neither is invented.
      const lost = cardFor("LostWren");
      expect(within(lost).queryByRole("link", { name: /View/ })).toBeNull();
      expect(within(lost).queryByText(/open report/)).toBeNull();
    });
  });

  describe("suspending the reported member (SCRUM-844)", () => {
    /** A promise the test settles, so the pending state can be inspected. */
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((settle) => {
        resolve = settle;
      });
      return { promise, resolve };
    };

    it("suspends only on request, shows progress on that card alone, then offers only the lift", async () => {
      queueFn.mockResolvedValue(
        page([
          report({ id: "report-a", reportedHandle: "LoudHeron" }),
          report({ id: "report-b", reportedHandle: "CalmFinch" }),
        ]),
      );
      const answer = deferred<unknown>();
      suspendFn.mockReturnValue(answer.promise);
      const user = userEvent.setup();

      renderQueue();
      await screen.findByRole("link", { name: "LoudHeron" });
      await drain();

      // Each writes an audit row, so loading the queue must not call either.
      expect(suspendFn).not.toHaveBeenCalled();
      expect(unsuspendFn).not.toHaveBeenCalled();
      // The queue does not say who is suspended, so both are offered.
      expect(
        within(cardFor("CalmFinch")).getByRole("button", {
          name: "Suspend CalmFinch",
        }),
      ).toBeVisible();
      expect(
        within(cardFor("CalmFinch")).getByRole("button", {
          name: "Lift CalmFinch's suspension",
        }),
      ).toBeVisible();

      await user.click(
        within(cardFor("CalmFinch")).getByRole("button", {
          name: "Suspend CalmFinch",
        }),
      );

      expect(
        await within(cardFor("CalmFinch")).findByRole("button", {
          name: "Suspending…",
        }),
      ).toHaveAttribute("aria-disabled", "true");
      // One at a time: the other card's control is held while this runs, and
      // pressing it asks for nothing.
      const otherSuspend = within(cardFor("LoudHeron")).getByRole("button", {
        name: "Suspend LoudHeron",
      });
      expect(otherSuspend).toHaveAttribute("aria-disabled", "true");
      await user.click(otherSuspend);
      await drain();
      expect(suspendFn).toHaveBeenCalledTimes(1);
      expect(suspendFn).toHaveBeenCalledWith({ reportId: "report-b" });

      await act(async () => {
        answer.resolve({ handle: "CalmFinch", suspended: true, changed: true });
      });

      const card = cardFor("CalmFinch");
      expect(
        await within(card).findByText("CalmFinch is suspended."),
      ).toBeVisible();
      expect(
        within(card).queryByRole("button", { name: "Suspend CalmFinch" }),
      ).toBeNull();
      expect(
        within(card).getByRole("button", {
          name: "Lift CalmFinch's suspension",
        }),
      ).toHaveAttribute("aria-disabled", "false");

      const other = cardFor("LoudHeron");
      expect(within(other).queryByText(/suspended\./)).toBeNull();
      expect(
        within(other).getByRole("button", { name: "Suspend LoudHeron" }),
      ).toHaveAttribute("aria-disabled", "false");
    });

    it("says when the member was already suspended, and lifts it from there", async () => {
      queueFn.mockResolvedValue(page([report()]));
      suspendFn.mockResolvedValue({
        handle: "QuietOtter",
        suspended: true,
        changed: false,
      });
      unsuspendFn.mockResolvedValue({
        handle: "QuietOtter",
        suspended: false,
        changed: true,
      });
      const user = userEvent.setup();

      renderQueue();
      await screen.findByRole("link", { name: "QuietOtter" });

      await user.click(
        screen.getByRole("button", { name: "Suspend QuietOtter" }),
      );
      // Not "is suspended": another moderator did it, and this click did not.
      expect(
        await screen.findByText("QuietOtter was already suspended."),
      ).toBeVisible();

      await user.click(
        screen.getByRole("button", { name: "Lift QuietOtter's suspension" }),
      );
      expect(
        await screen.findByText("QuietOtter's suspension is lifted."),
      ).toBeVisible();
      expect(unsuspendFn).toHaveBeenCalledWith({ reportId: "report-1" });
      expect(
        screen.queryByRole("button", { name: "Lift QuietOtter's suspension" }),
      ).toBeNull();
      expect(
        screen.getByRole("button", { name: "Suspend QuietOtter" }),
      ).toBeVisible();
      expect(screen.queryByText(/already suspended/)).toBeNull();
    });

    it("shows the answer on every card about the same member", async () => {
      queueFn.mockResolvedValue(
        page([
          report({ id: "report-a", contentSnapshot: "First thing they said" }),
          report({ id: "report-b", contentSnapshot: "Second thing they said" }),
        ]),
      );
      suspendFn.mockResolvedValue({
        handle: "QuietOtter",
        suspended: true,
        changed: true,
      });
      const user = userEvent.setup();

      renderQueue();
      await screen.findByText("First thing they said");
      const [first, second] = screen.getAllByRole("listitem");

      await user.click(
        within(second!).getByRole("button", { name: "Suspend QuietOtter" }),
      );

      // A suspension is the member's, not the report's.
      expect(
        await within(first!).findByText("QuietOtter is suspended."),
      ).toBeVisible();
      expect(
        within(second!).getByText("QuietOtter is suspended."),
      ).toBeVisible();
      expect(suspendFn).toHaveBeenCalledWith({ reportId: "report-b" });
    });

    it("shows a refusal on the card it was about, and keeps the control", async () => {
      queueFn.mockResolvedValue(
        page([
          report({ id: "report-a", reportedHandle: "LoudHeron" }),
          report({ id: "report-b", reportedHandle: "CalmFinch" }),
        ]),
      );
      suspendFn.mockRejectedValue(
        trpcError("FORBIDDEN", "You can't suspend your own account."),
      );
      const user = userEvent.setup();

      renderQueue();
      await screen.findByRole("link", { name: "LoudHeron" });

      await user.click(
        within(cardFor("LoudHeron")).getByRole("button", {
          name: "Suspend LoudHeron",
        }),
      );

      expect(
        await within(cardFor("LoudHeron")).findByRole("alert"),
      ).toHaveTextContent("You can't suspend your own account.");
      expect(
        within(cardFor("LoudHeron")).getByRole("button", {
          name: "Suspend LoudHeron",
        }),
      ).toHaveAttribute("aria-disabled", "false");
      expect(
        within(cardFor("CalmFinch")).queryByRole("alert"),
      ).not.toBeInTheDocument();
    });

    it("offers no suspension on a report about a user with no profile", async () => {
      queueFn.mockResolvedValue(
        page([
          report({ id: "report-known", reportedHandle: "LoudHeron" }),
          report({
            id: "report-orphan",
            reportedHandle: UNKNOWN_REPORTED_HANDLE,
          }),
        ]),
      );

      renderQueue();
      // Positive control: a card with a real handle has the control.
      expect(
        await screen.findByRole("button", { name: "Suspend LoudHeron" }),
      ).toBeVisible();

      const orphan = screen
        .getAllByRole("listitem")
        .find((item) =>
          within(item).queryByText(new RegExp(`by ${UNKNOWN_REPORTED_HANDLE}`)),
        );
      expect(orphan).toBeDefined();
      expect(
        within(orphan!).queryByRole("button", { name: /Suspend|Lift/ }),
      ).toBeNull();
    });
  });
});
