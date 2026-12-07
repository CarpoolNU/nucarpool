import { readableError } from "./readableError";

describe("readableError", () => {
  it("has nothing to say about a query that did not fail", () => {
    expect(readableError(undefined)).toBeNull();
  });

  it("passes through a message the service wrote for a person", () => {
    // The services write their refusals as sentences — see `ErrorNote` — and
    // replacing one with a generic apology would throw away the only part of
    // the failure that tells the reader what to do about it.
    expect(readableError("No such category: bogus")).toBe(
      "No such category: bogus",
    );
  });

  it("replaces the validator's issue list, which is written for a developer", () => {
    // What `posts.list` answers a pasted `?q=<101 chars>` with. tRPC puts the
    // serialized `ZodError` issues in `message`, and rendering that puts
    // `"code": "too_big"` and a JSON path on screen in a reading column.
    const dump = JSON.stringify([
      {
        origin: "string",
        code: "too_big",
        maximum: 100,
        inclusive: true,
        path: ["search"],
        message: "Too big: expected string to have <=100 characters",
      },
    ]);

    expect(readableError(dump)).toBe(
      "That link asked for something this page can't request.",
    );
  });

  it("leaves a sentence that merely begins with a bracket alone", () => {
    // The test that keeps the check from being `startsWith("[")`.
    expect(readableError("[Parking] posts are closed to new replies.")).toBe(
      "[Parking] posts are closed to new replies.",
    );
  });

  it("replaces any serialized JSON, not only a list of issues", () => {
    // SCRUM-783's bar is that no Community page shows an error opening with
    // `[` or `{`. A JSON value is never a sentence, whatever its shape, so the
    // shape of the issue list is not what decides it.
    expect(readableError("[1, 2, 3]")).toBe(
      "That link asked for something this page can't request.",
    );
    expect(readableError('{ "code": "BAD_REQUEST" }')).toBe(
      "That link asked for something this page can't request.",
    );
  });

  it("leaves a sentence that merely begins with a brace alone", () => {
    expect(readableError("{handle} is taken.")).toBe("{handle} is taken.");
  });

  describe("a request that never reached the server", () => {
    // The browser's own `TypeError` text, which tRPC passes through as the
    // client error's message: Chromium, WebKit and Gecko in that order. None
    // of them tells a student what happened or what to do (SCRUM-810).
    it.each([
      "Failed to fetch",
      "Load failed",
      "NetworkError when attempting to fetch resource.",
    ])("replaces %p with a sentence about the connection", (message) => {
      expect(readableError(message)).toBe(
        "Couldn't reach CarpoolNU — check your connection and try again.",
      );
      // A form's failure is the same failure: the person did nothing wrong.
      expect(readableError(message, "submission")).toBe(
        "Couldn't reach CarpoolNU — check your connection and try again.",
      );
    });

    it("leaves a service's sentence that merely mentions fetching alone", () => {
      // Matched whole, so a refusal a service wrote is never mistaken for one.
      expect(readableError("Failed to fetch the category list.")).toBe(
        "Failed to fetch the category list.",
      );
    });
  });

  describe("for a submission", () => {
    /**
     * What `posts.create` answered on 2026-12-02 with no category rows: the
     * composer sent `categorySlug: ""` and the router's `min(1)` refused it.
     * Pretty-printed, as tRPC sends it, so the leading whitespace and
     * newlines are part of what is recognised.
     */
    const dump = JSON.stringify(
      [
        {
          origin: "string",
          code: "too_small",
          minimum: 1,
          inclusive: true,
          path: ["categorySlug"],
          message: "Too small: expected string to have >=1 characters",
        },
      ],
      null,
      2,
    );

    it("replaces the validator's issue list with a sentence about the form", () => {
      // The request fallback blames a link, which is wrong for a form the
      // person just filled in.
      expect(readableError(dump, "submission")).toBe(
        "That couldn't be sent as written. Check what you entered and try again.",
      );
    });

    it("still passes through a refusal the service wrote", () => {
      // `TEXT_TOO_LONG` is BAD_REQUEST too, and is a sentence worth keeping.
      expect(
        readableError(
          "Content is too long — 2000 characters at most.",
          "submission",
        ),
      ).toBe("Content is too long — 2000 characters at most.");
    });
  });
});
