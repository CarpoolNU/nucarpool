import { identityPanelState } from "./identityPanel";

const ACCOUNT = {
  userId: "nucarpool-user-id-author",
  name: "Alex Author",
  email: "author@northeastern.edu",
};

const base = {
  reportId: "report-1",
  requestedReportId: undefined as string | undefined,
  isPending: false,
  result: undefined as
    { reportId: string; account: typeof ACCOUNT | null } | undefined,
  error: null as string | null,
};

describe("identityPanelState", () => {
  it("shows nothing on a card nobody asked about", () => {
    expect(identityPanelState(base)).toEqual({ kind: "idle" });
  });

  it("shows the account on the card that was asked about", () => {
    expect(
      identityPanelState({
        ...base,
        requestedReportId: "report-1",
        result: { reportId: "report-1", account: ACCOUNT },
      }),
    ).toEqual({ kind: "account", account: ACCOUNT });
  });

  it("keeps one card's identity off every other card", () => {
    const answered = {
      ...base,
      requestedReportId: "report-1",
      result: { reportId: "report-1", account: ACCOUNT },
    };

    expect(identityPanelState({ ...answered, reportId: "report-2" })).toEqual({
      kind: "idle",
    });
  });

  it("will not show an answer about one report under another, even if asked about that one", () => {
    // The request moved on; the stale answer still names the report it is
    // about, and that is what disqualifies it.
    expect(
      identityPanelState({
        ...base,
        reportId: "report-2",
        requestedReportId: "report-2",
        result: { reportId: "report-1", account: ACCOUNT },
      }),
    ).toEqual({ kind: "resolving" });
  });

  it("reports that the account is gone", () => {
    expect(
      identityPanelState({
        ...base,
        requestedReportId: "report-1",
        result: { reportId: "report-1", account: null },
      }),
    ).toEqual({ kind: "noAccount" });
  });

  it("shows a refusal on the card it was asked about", () => {
    expect(
      identityPanelState({
        ...base,
        requestedReportId: "report-1",
        error: "Only moderators can do that.",
      }),
    ).toEqual({ kind: "error", message: "Only moderators can do that." });
  });

  it("keeps a refusal off every other card", () => {
    expect(
      identityPanelState({
        ...base,
        reportId: "report-2",
        requestedReportId: "report-1",
        error: "Only moderators can do that.",
      }),
    ).toEqual({ kind: "idle" });
  });

  it("shows progress while the call is in flight", () => {
    expect(
      identityPanelState({
        ...base,
        requestedReportId: "report-1",
        isPending: true,
      }),
    ).toEqual({ kind: "resolving" });
  });

  it("prefers progress over the answer it is replacing", () => {
    // A second call on the same card: the old account must not sit on screen
    // looking like the answer to the request now running.
    expect(
      identityPanelState({
        ...base,
        requestedReportId: "report-1",
        isPending: true,
        result: { reportId: "report-1", account: ACCOUNT },
      }),
    ).toEqual({ kind: "resolving" });
  });
});
