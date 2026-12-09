import { shouldAutoHide } from "./autoHide";

/**
 * The boundary values are literals, not `COMMUNITY_AUTOHIDE_REPORTERS ± n`
 * (SCRUM-747). A boundary computed from the constant moves whenever the
 * constant moves, so it only checks the comparison operator and still passes
 * if the number is changed by mistake. Written as literals, raising the
 * threshold fails "at the threshold", and lowering it fails "below the
 * threshold". Changing the threshold on purpose means changing these too.
 */
describe("shouldAutoHide", () => {
  it("is false below the threshold", () => {
    expect(
      shouldAutoHide({ distinctOpenReporters: 2, hasDismissedReport: false }),
    ).toBe(false);
  });

  it("is true at the threshold", () => {
    expect(
      shouldAutoHide({ distinctOpenReporters: 3, hasDismissedReport: false }),
    ).toBe(true);
  });

  it("is true above the threshold", () => {
    expect(
      shouldAutoHide({ distinctOpenReporters: 7, hasDismissedReport: false }),
    ).toBe(true);
  });

  it("stays false once a moderator has dismissed a report on this target", () => {
    expect(
      shouldAutoHide({ distinctOpenReporters: 9, hasDismissedReport: true }),
    ).toBe(false);
  });
});
