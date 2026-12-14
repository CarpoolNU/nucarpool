import type { SuspensionResult } from "../../server/community/moderation/public";
import { suspensionPanelState, suspensionSentence } from "./suspensionPanel";

const SUSPENDED: SuspensionResult = {
  handle: "QuietOtter",
  suspended: true,
  changed: true,
};

const outcomes = (...results: SuspensionResult[]) =>
  new Map(results.map((result) => [result.handle, result]));

describe("suspensionPanelState", () => {
  it("knows nothing about a member nobody here has asked about", () => {
    expect(
      suspensionPanelState({
        reportId: "report-1",
        handle: "QuietOtter",
        outcomes: outcomes(),
        request: null,
      }),
    ).toEqual({ known: null, pending: null, error: null });
  });

  it("shows an answer on every card about that handle, whichever card asked", () => {
    const request = {
      reportId: "report-2",
      action: "suspend" as const,
      isPending: false,
      error: null,
    };

    expect(
      suspensionPanelState({
        reportId: "report-1",
        handle: "QuietOtter",
        outcomes: outcomes(SUSPENDED),
        request,
      }).known,
    ).toEqual(SUSPENDED);
    expect(
      suspensionPanelState({
        reportId: "report-3",
        handle: "LoudHeron",
        outcomes: outcomes(SUSPENDED),
        request,
      }).known,
    ).toBeNull();
  });

  it("shows progress only on the card that asked", () => {
    const request = {
      reportId: "report-1",
      action: "unsuspend" as const,
      isPending: true,
      error: null,
    };

    expect(
      suspensionPanelState({
        reportId: "report-1",
        handle: "QuietOtter",
        outcomes: outcomes(SUSPENDED),
        request,
      }),
    ).toEqual({ known: SUSPENDED, pending: "unsuspend", error: null });
    expect(
      suspensionPanelState({
        reportId: "report-2",
        handle: "QuietOtter",
        outcomes: outcomes(SUSPENDED),
        request,
      }).pending,
    ).toBeNull();
  });

  it("shows a refusal only on the card that asked, and keeps what was known", () => {
    const request = {
      reportId: "report-1",
      action: "unsuspend" as const,
      isPending: false,
      error: "Report not found.",
    };

    expect(
      suspensionPanelState({
        reportId: "report-1",
        handle: "QuietOtter",
        outcomes: outcomes(SUSPENDED),
        request,
      }),
    ).toEqual({ known: SUSPENDED, pending: null, error: "Report not found." });
    expect(
      suspensionPanelState({
        reportId: "report-2",
        handle: "QuietOtter",
        outcomes: outcomes(SUSPENDED),
        request,
      }).error,
    ).toBeNull();
  });
});

describe("suspensionSentence", () => {
  it.each([
    [true, true, "QuietOtter is suspended."],
    [true, false, "QuietOtter was already suspended."],
    [false, true, "QuietOtter's suspension is lifted."],
    [false, false, "QuietOtter was not suspended."],
  ])(
    "suspended %s, changed %s: %s",
    (suspended: boolean, changed: boolean, sentence: string) => {
      expect(
        suspensionSentence({ handle: "QuietOtter", suspended, changed }),
      ).toBe(sentence);
    },
  );
});
