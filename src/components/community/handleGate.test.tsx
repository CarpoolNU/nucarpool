import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { HandleGate } from "./handleGate";
import { resetTrpcSpies, trpcSpies } from "../../testing/trpcHarness";

/**
 * The handle gate's two choices (SCRUM-867).
 *
 * The gate used to be a text box. It now offers the student's first name,
 * which the server derives, or a pseudonym the server generates, and each
 * shows the handle it would give before anything is claimed. These cases
 * pin what the gate sends for each choice, and that it never sends a handle
 * the server did not offer.
 */

const fns = {
  choices: jest.fn(),
  claim: jest.fn(),
  me: jest.fn(),
};

jest.mock("../../utils/trpc", () =>
  require("../../testing/trpcHarness").buildTrpcMock({
    "community.profiles.handleChoices": { query: () => fns.choices() },
    "community.profiles.create": {
      mutation: (variables: unknown) => fns.claim(variables),
    },
    "community.profiles.me": { query: () => fns.me() },
  }),
);

/** A tRPC-shaped failure, as the client hands it to `onError`. */
const trpcError = (code: string, message: string) =>
  Object.assign(new Error(message), { data: { code } });

const OFFERED = { firstName: "Jonathan", pseudonym: "QuietHusky42" };
const onClaimed = jest.fn();

beforeEach(() => {
  resetTrpcSpies();
  for (const fn of Object.values(fns)) fn.mockReset();
  onClaimed.mockReset();
  fns.choices.mockResolvedValue(OFFERED);
  fns.claim.mockResolvedValue({ handle: "Jonathan", memberSince: "2026-12" });
  fns.me.mockResolvedValue(null);
});

const renderGate = () =>
  render(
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
      <HandleGate reason="post" onClaimed={onClaimed} />
    </QueryClientProvider>,
  );

const firstNameOption = () =>
  screen.getByRole("radio", { name: /^Use my first name/ });
const pseudonymOption = () =>
  screen.getByRole("radio", { name: /^Use a pseudonym/ });
const claimButton = () => screen.getByRole("button", { name: "Claim handle" });

describe("the handle gate", () => {
  it("offers exactly two choices, each naming the handle it gives, and no box to type in", async () => {
    renderGate();

    expect(
      await screen.findByRole("radio", { name: "Use my first name: Jonathan" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("radio", { name: "Use a pseudonym: QuietHusky42" }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("radio")).toHaveLength(2);
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("chooses neither for the student, so Claim waits for a choice", async () => {
    renderGate();
    await screen.findAllByRole("radio");

    expect(firstNameOption()).not.toBeChecked();
    expect(pseudonymOption()).not.toBeChecked();
    expect(claimButton()).toBeDisabled();
  });

  it("says plainly that the first name is shown to everyone, permanently, and that a pseudonym is not anonymity", async () => {
    renderGate();
    await screen.findAllByRole("radio");

    expect(firstNameOption()).toHaveAccessibleDescription(
      "Every Community member will see your first name as your handle, permanently. Nothing else from your carpool profile is shown.",
    );
    expect(
      screen.getByText(
        "Either way, a handle is not anonymity. NUCarpool admins can see whose account a handle belongs to when they review a report, and every time they look, it is recorded. People who run NUCarpool's systems can also find it, and others may recognize you from what you write or when you post.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/You can't change it later/)).toBeInTheDocument();
  });

  it("claims the first name without sending any name", async () => {
    const user = userEvent.setup();
    renderGate();

    await user.click(await screen.findByRole("radio", { name: /first name/ }));
    await user.click(claimButton());

    await waitFor(() => expect(onClaimed).toHaveBeenCalled());
    // The server derives the handle; the client sends only the choice.
    expect(fns.claim).toHaveBeenCalledWith({ kind: "firstName" });
  });

  it("claims the pseudonym it showed", async () => {
    const user = userEvent.setup();
    renderGate();

    await user.click(await screen.findByRole("radio", { name: /pseudonym/ }));
    await user.click(claimButton());

    await waitFor(() => expect(onClaimed).toHaveBeenCalled());
    expect(fns.claim).toHaveBeenCalledWith({
      kind: "pseudonym",
      handle: "QuietHusky42",
    });
  });

  it("asks for another pseudonym without claiming, and claims the new one", async () => {
    const user = userEvent.setup();
    renderGate();
    await screen.findAllByRole("radio");
    fns.choices.mockResolvedValue({ ...OFFERED, pseudonym: "SwiftOtter17" });

    await user.click(screen.getByRole("button", { name: "Give me another" }));

    expect(
      await screen.findByRole("radio", {
        name: "Use a pseudonym: SwiftOtter17",
      }),
    ).toBeInTheDocument();
    expect(fns.claim).not.toHaveBeenCalled();
    expect(
      trpcSpies("community.profiles.handleChoices").queryFn,
    ).toHaveBeenCalledTimes(2);

    await user.click(pseudonymOption());
    await user.click(claimButton());

    await waitFor(() =>
      expect(fns.claim).toHaveBeenCalledWith({
        kind: "pseudonym",
        handle: "SwiftOtter17",
      }),
    );
  });

  it("keeps the shown pseudonym, and says why, when another cannot be had", async () => {
    const user = userEvent.setup();
    renderGate();
    await screen.findAllByRole("radio");
    fns.choices.mockRejectedValue(
      trpcError(
        "TOO_MANY_REQUESTS",
        "You're doing that too often. Try again in an hour.",
      ),
    );

    await user.click(screen.getByRole("button", { name: "Give me another" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "You're doing that too often. Try again in an hour.",
    );
    expect(
      screen.getByRole("radio", { name: "Use a pseudonym: QuietHusky42" }),
    ).toBeEnabled();
  });

  it("turns off the first name, and says why, when it cannot make a handle", async () => {
    const user = userEvent.setup();
    fns.choices.mockResolvedValue({
      firstName: null,
      pseudonym: "QuietHusky42",
    });
    renderGate();

    const firstName = await screen.findByRole("radio", {
      name: "Use my first name",
    });
    expect(firstName).toBeDisabled();
    expect(firstName).toHaveAccessibleDescription(
      "Your first name can't be made into a handle: handles use only the letters A to Z, and a few words are kept for staff. Choose a pseudonym instead.",
    );

    await user.click(pseudonymOption());
    await user.click(claimButton());
    await waitFor(() =>
      expect(fns.claim).toHaveBeenCalledWith({
        kind: "pseudonym",
        handle: "QuietHusky42",
      }),
    );
  });

  it("offers a fresh pseudonym when the shown one was taken before the claim", async () => {
    const user = userEvent.setup();
    fns.claim.mockRejectedValue(
      trpcError("CONFLICT", "That handle is already taken."),
    );
    renderGate();

    await user.click(await screen.findByRole("radio", { name: /pseudonym/ }));
    fns.choices.mockResolvedValue({ ...OFFERED, pseudonym: "SwiftOtter17" });
    await user.click(claimButton());

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "That handle is already taken.",
    );
    expect(
      await screen.findByRole("radio", {
        name: "Use a pseudonym: SwiftOtter17",
      }),
    ).toBeInTheDocument();
    expect(onClaimed).not.toHaveBeenCalled();
  });

  it("does not ask for new options when a first-name claim is refused", async () => {
    const user = userEvent.setup();
    fns.claim.mockRejectedValue(
      trpcError("BAD_REQUEST", "Accept the terms of use first."),
    );
    renderGate();

    await user.click(await screen.findByRole("radio", { name: /first name/ }));
    await user.click(claimButton());

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Accept the terms of use first.",
    );
    expect(
      trpcSpies("community.profiles.handleChoices").queryFn,
    ).toHaveBeenCalledTimes(1);
  });

  it("says so, and offers a retry, when the options cannot be loaded", async () => {
    const user = userEvent.setup();
    fns.choices.mockRejectedValueOnce(
      trpcError("INTERNAL_SERVER_ERROR", "Something went wrong."),
    );
    renderGate();

    expect(
      await screen.findByText("Couldn't load your handle options"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("radio")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findAllByRole("radio")).toHaveLength(2);
  });
});
