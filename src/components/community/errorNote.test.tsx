import { render, screen } from "@testing-library/react";
import { ErrorNote } from "./shell";

/**
 * `ErrorNote` is where every Community refusal reaches the screen, so it is
 * where SCRUM-783's bar is held: no error that opens with `[` or `{` is ever
 * shown. Holding it here rather than at each of the ten call sites means a
 * mutation added next month is covered without anyone remembering to be.
 */
describe("ErrorNote", () => {
  it("replaces a serialized validator refusal with a sentence", () => {
    const dump = JSON.stringify([
      {
        code: "too_big",
        maximum: 2000,
        path: ["content"],
        message: "Too big: expected string to have <=2000 characters",
      },
    ]);
    render(<ErrorNote>{dump}</ErrorNote>);

    expect(screen.getByRole("alert")).toHaveTextContent(
      "That couldn't be sent as written. Check what you entered and try again.",
    );
  });

  it("shows a refusal the service wrote as it was written", () => {
    render(<ErrorNote>That post isn&apos;t available.</ErrorNote>);

    expect(screen.getByRole("alert")).toHaveTextContent(
      "That post isn't available.",
    );
  });

  it("renders non-text children untouched", () => {
    // An element child is markup the caller wrote, never a server message.
    render(
      <ErrorNote>
        <strong>[draft]</strong> was not saved.
      </ErrorNote>,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(
      "[draft] was not saved.",
    );
  });
});
