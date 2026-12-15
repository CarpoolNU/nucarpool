import { editDraftState, newDraftState, type DraftField } from "./editDraft";

const field = (value: string, original: string, max = 150): DraftField => ({
  value,
  original,
  max,
});

describe("editDraftState", () => {
  it("accepts a draft that changed and fits", () => {
    const state = editDraftState([field("New title", "Old title")]);

    expect(state).toEqual({ canSubmit: true, blockedBy: null });
  });

  it("refuses a draft nobody has changed", () => {
    const state = editDraftState([field("Same", "Same")]);

    expect(state).toEqual({ canSubmit: false, blockedBy: "unchanged" });
  });

  /**
   * The server trims before it stores, so whitespace either side is not a
   * change it would record — it would spend a `CONTENT_EDIT` charge and set
   * `editedAt` to write the identical row.
   */
  it("treats a whitespace-only difference as unchanged", () => {
    const state = editDraftState([field("  Same  ", "Same")]);

    expect(state.blockedBy).toBe("unchanged");
  });

  it("refuses an edit that leaves only invisible characters", () => {
    const state = editDraftState([field("\u200B\u200B", "Old title")]);

    expect(state).toEqual({ canSubmit: false, blockedBy: "empty" });
  });

  it("refuses a field emptied out", () => {
    const state = editDraftState([field("   ", "Old title")]);

    expect(state).toEqual({ canSubmit: false, blockedBy: "empty" });
  });

  it("refuses a field over its column width", () => {
    const state = editDraftState([field("x".repeat(151), "Old title", 150)]);

    expect(state).toEqual({ canSubmit: false, blockedBy: "too-long" });
  });

  /**
   * The router's Zod schema is `z.string().max(N)` on the input as sent, and it
   * runs before the service trims anything. So a value that fits once trimmed
   * but not as typed is refused with the validator's issue list (SCRUM-783),
   * and the button has to go dead on it.
   */
  it("measures the value as typed against the maximum, as the router does", () => {
    const state = editDraftState([
      field(`  ${"x".repeat(150)}  `, "Old title", 150),
    ]);

    expect(state).toEqual({ canSubmit: false, blockedBy: "too-long" });
  });

  it("accepts a value exactly at the maximum", () => {
    const state = editDraftState([field("x".repeat(150), "Old title", 150)]);

    expect(state.canSubmit).toBe(true);
  });

  it("is submittable when any one of several fields changed", () => {
    const state = editDraftState([
      field("Same title", "Same title"),
      field("New body", "Old body", 5000),
    ]);

    expect(state.canSubmit).toBe(true);
  });

  it("is unchanged only when every field is", () => {
    const state = editDraftState([
      field("Same title", "Same title"),
      field("Same body", "Same body", 5000),
    ]);

    expect(state.blockedBy).toBe("unchanged");
  });

  /**
   * Emptiness is reported ahead of length, and the order is pinned rather than
   * incidental: a person who has cleared one field and overrun another is told
   * about the empty one, which is the fault they are one keystroke from having
   * caused.
   */
  it("reports an empty field ahead of an over-long one", () => {
    const state = editDraftState([
      field("", "Old title"),
      field("x".repeat(5001), "Old body", 5000),
    ]);

    expect(state.blockedBy).toBe("empty");
  });

  it("reports a length fault ahead of an unchanged draft", () => {
    // Reachable when the stored value is already over a maximum that has since
    // been tightened: nothing has changed, and it still cannot be saved.
    const state = editDraftState([
      field("x".repeat(151), "x".repeat(151), 150),
    ]);

    expect(state.blockedBy).toBe("too-long");
  });
});

/**
 * The composers' gate. A new post or reply has nothing to compare against, so
 * "unchanged" is not a reason; the other two are the same rules, in the same
 * order, as an edit's.
 */
describe("newDraftState", () => {
  it("accepts a draft that has text and fits", () => {
    expect(newDraftState([{ value: "Hello", max: 2000 }])).toEqual({
      canSubmit: true,
      blockedBy: null,
    });
  });

  it("refuses a blank draft", () => {
    expect(newDraftState([{ value: "  \n ", max: 2000 }])).toEqual({
      canSubmit: false,
      blockedBy: "empty",
    });
  });

  it("refuses a draft of only invisible characters, as the server would (SCRUM-864)", () => {
    // Zero-width space, Hangul filler and Braille blank, as escapes.
    expect(
      newDraftState([
        { value: "\u200B\u3164\u2800", max: 150 },
        { value: "A real body", max: 5000 },
      ]),
    ).toEqual({ canSubmit: false, blockedBy: "empty" });
  });

  it("accepts visible text that carries an invisible character inside it", () => {
    expect(
      newDraftState([
        { value: "On my way \u{1F469}\u200D\u{1F4BB}", max: 2000 },
      ]),
    ).toEqual({ canSubmit: true, blockedBy: null });
  });

  it("refuses a draft one character over, where the counter reads -1", () => {
    expect(newDraftState([{ value: "x".repeat(2001), max: 2000 }])).toEqual({
      canSubmit: false,
      blockedBy: "too-long",
    });
  });

  it("refuses when any one of several fields is over", () => {
    const state = newDraftState([
      { value: "A fine title", max: 150 },
      { value: "x".repeat(5001), max: 5000 },
    ]);

    expect(state.blockedBy).toBe("too-long");
  });

  it("reports an empty field ahead of an over-long one", () => {
    const state = newDraftState([
      { value: "", max: 150 },
      { value: "x".repeat(5001), max: 5000 },
    ]);

    expect(state.blockedBy).toBe("empty");
  });
});
