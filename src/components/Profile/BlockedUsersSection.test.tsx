import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act } from "react";
import BlockedUsersSection from "./BlockedUsersSection";
import { toastSpies } from "../../testing/toastStub";
import { recordInvalidations } from "../../testing/invalidationRecorder";

/**
 * The profile's blocked-users list.
 *
 * Pinned here: every state of the query reads as itself (loading, failed,
 * empty, a list), Unblock sends only that person's id, a success refreshes
 * what the block was hiding, and none of it can submit the profile form it
 * sits beside.
 */

type Entry = { userId: string; name: string; blockedAt: Date };

const mockQuery: {
  isPending: boolean;
  isError: boolean;
  data: Entry[] | undefined;
  refetch: jest.Mock;
} = { isPending: false, isError: false, data: [], refetch: jest.fn() };

const mockUnblock = jest.fn();
const mockUnblockOptions: {
  onSuccess?: (data: unknown, variables: { userId: string }) => Promise<void>;
} = {};

/*
 * `useTRPC()` and `useQueryClient()` hand back the recorder, so the unblock's
 * invalidations are read as the set of filters they built rather than a count
 * of spies. `useQuery` and `useMutation` stay literal stand-ins, as they were
 * under the classic proxy: this suite drives the list's states and the
 * mutation's `onSuccess` directly.
 */
let mockRecorder = recordInvalidations();

jest.mock("../../utils/trpc", () => ({
  useTRPC: () => mockRecorder.trpc,
}));

jest.mock("@tanstack/react-query", () => ({
  ...jest.requireActual("@tanstack/react-query"),
  useQueryClient: () => mockRecorder.queryClient,
  useQuery: () => mockQuery,
  useMutation: (options: typeof mockUnblockOptions) => {
    Object.assign(mockUnblockOptions, options);
    return { mutate: mockUnblock, isPending: false };
  },
}));

jest.mock("react-toastify/unstyled", () =>
  require("../../testing/toastStub").buildToastMock(),
);
const mockToast = toastSpies();

/*
 * Fixed instants, not `new Date()`: the rendered date is an assertion now, and
 * `format` is local-time. Midday UTC so the calendar day is the same in both
 * timezones CI runs the suite under - see `jest.shared.config.js`.
 */
const TAYLOR = {
  userId: "user-taylor",
  name: "Taylor",
  blockedAt: new Date("2026-03-04T12:00:00.000Z"),
};
const JORDAN = {
  userId: "user-jordan",
  name: "Jordan",
  blockedAt: new Date("2025-11-19T12:00:00.000Z"),
};

/**
 * What a block or an unblock makes stale: the list in
 * `src/utils/blocks/invalidateBlockCaches.ts`, written out rather than
 * imported, so the assertion is not the code agreeing with itself.
 */
const BLOCK_CACHES = [
  "mapbox.geoJsonUserList.invalidate",
  "user.blocks.me.invalidate",
  "user.favorites.me.invalidate",
  "user.messages.conversation.invalidate",
  "user.messages.getUnreadMessageCount.invalidate",
  "user.recommendations.me.invalidate",
  "user.requests.me.invalidate",
];

beforeEach(() => {
  jest.clearAllMocks();
  mockRecorder = recordInvalidations();
  Object.assign(mockQuery, { isPending: false, isError: false, data: [] });
});

describe("BlockedUsersSection", () => {
  it("says so when nobody is blocked", () => {
    render(<BlockedUsersSection />);

    expect(
      screen.getByRole("heading", { name: "Blocked Users" }),
    ).toBeInTheDocument();
    expect(screen.getByText("You haven't blocked anyone.")).toBeInTheDocument();
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
  });

  it("reports a failed load as a failure with a retry, not as an empty list", async () => {
    Object.assign(mockQuery, { isError: true, data: undefined });
    render(<BlockedUsersSection />);

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(
      screen.queryByText("You haven't blocked anyone."),
    ).not.toBeInTheDocument();

    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: /try again|retry/i }));
    expect(mockQuery.refetch).toHaveBeenCalled();
  });

  it("lists each blocked person with their own Unblock", async () => {
    mockQuery.data = [TAYLOR, JORDAN];
    render(<BlockedUsersSection />);

    const rows = within(screen.getByRole("list")).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      "TaylorBlocked Mar 04 2026Unblock",
      "JordanBlocked Nov 19 2025Unblock",
    ]);

    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Unblock Jordan" }));

    expect(mockUnblock).toHaveBeenCalledTimes(1);
    expect(mockUnblock).toHaveBeenCalledWith({ userId: JORDAN.userId });
  });

  /*
   * `blocks.me` returns `blockedAt` for every row, and the list has to show
   * it. A list of names and buttons alone gives a reader no way to place any
   * of it in time.
   *
   * The `<time>` is asserted separately from the visible text because the two
   * carry different things - the machine-readable instant survives whatever
   * the display format becomes, and it is what would break silently if
   * somebody stringified the date on the way through.
   */
  it("says when each block was placed, machine-readably as well as visibly", () => {
    mockQuery.data = [TAYLOR, JORDAN];
    const { container } = render(<BlockedUsersSection />);

    expect(screen.getByText("Blocked Mar 04 2026")).toBeInTheDocument();
    expect(screen.getByText("Blocked Nov 19 2025")).toBeInTheDocument();

    const stamps = Array.from(container.querySelectorAll("time"));
    expect(stamps.map((stamp) => stamp.getAttribute("dateTime"))).toEqual([
      TAYLOR.blockedAt.toISOString(),
      JORDAN.blockedAt.toISOString(),
    ]);
  });

  it("refreshes what the block was hiding, and names who was unblocked", async () => {
    mockQuery.data = [TAYLOR];
    render(<BlockedUsersSection />);

    await act(async () => {
      await mockUnblockOptions.onSuccess?.(
        { blocked: false },
        { userId: TAYLOR.userId },
      );
    });

    // The set and the count: sorted `calls`, so a double invalidation fails.
    expect([...mockRecorder.calls].sort()).toEqual(BLOCK_CACHES);
    expect(mockToast.success).toHaveBeenCalledWith("You unblocked Taylor.");
  });

  it("cannot submit a form it is rendered inside", async () => {
    // It sits beside the profile's react-hook-form. A default-typed button
    // would submit it, so an Unblock would also run Save Changes.
    mockQuery.data = [TAYLOR];
    const onSubmit = jest.fn((event: { preventDefault: () => void }) =>
      event.preventDefault(),
    );
    render(
      <form onSubmit={onSubmit}>
        <BlockedUsersSection />
      </form>,
    );

    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Unblock Taylor" }));

    expect(onSubmit).not.toHaveBeenCalled();
    expect(mockUnblock).toHaveBeenCalledTimes(1);
  });
});
