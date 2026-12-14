import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import PastConnectionsSection from "./PastConnectionsSection";
import { BLOCK_GROUP_MEMBER_MESSAGE } from "../../server/router/user/blocks";
import { PAIRING_RETENTION_MONTHS } from "../../server/db/carpoolPairing";
import { CONTACT_RETENTION_MONTHS } from "../../server/db/messageContact";
import { toastSpies } from "../../testing/toastStub";
import { trpcSpies } from "../../testing/trpcHarness";

/**
 * The profile's past-carpools list (SCRUM-623).
 *
 * This is the only surface from which someone can be reported or blocked
 * after the connection has ended - every other entry point to
 * `UserActionsMenu` needs a live card or a live conversation, and a parting
 * destroys both. So what this file pins is mostly that the row survives the
 * things that could silently remove it:
 *
 *   - every query state reads as itself, and a failure is not an empty list;
 *   - a refused block leaves the row, and the menu, exactly where they were;
 *   - so does a failed report.
 *
 * The real `UserActionsMenu` is rendered rather than a stand-in, because the
 * refusal path runs through its mutation options and a stand-in would prove
 * nothing about it. Its own behaviour is pinned in `UserActionsMenu.test.tsx`;
 * what is new here is that this list keeps its row when that behaviour fails.
 */

type Entry = { userId: string; name: string; endedAt: Date };

/** What the next fetch of `user.pastConnections.me` resolves or throws. */
let mockNextResult: () => Entry[] = () => [];

const mockBlock = jest.fn();
const mockReport = jest.fn();
const mockBlockOptions: {
  onSuccess?: () => Promise<void>;
  onError?: (error: { message: string }) => void;
} = {};
const mockReportOptions: {
  onSuccess?: (data: unknown) => void | Promise<void>;
  onError?: (error: { message: string }) => void;
} = {};
const mockInvalidate = jest.fn();

/*
 * Two shapes, because the file renders two generations of component. The
 * section's own query goes through `useTRPC()` (SCRUM-855), so it comes from
 * the shared harness and runs on a real React Query. `UserActionsMenu` still
 * calls the classic proxy for its block and report mutations, and the literal
 * fake below captures their options so a test can fire `onError` by hand.
 */
jest.mock("../../utils/trpc", () => {
  const invalidatable = () => ({ invalidate: mockInvalidate });
  const { useTRPC } = require("../../testing/trpcHarness").buildTrpcMock({
    "user.pastConnections.me": { query: () => mockNextResult() },
  });
  return {
    useTRPC,
    trpc: {
      useUtils: () => ({
        user: {
          blocks: { me: invalidatable() },
          recommendations: { me: invalidatable() },
          favorites: { me: invalidatable() },
          requests: { me: invalidatable() },
          messages: {
            getUnreadMessageCount: invalidatable(),
            conversation: invalidatable(),
          },
        },
        mapbox: { geoJsonUserList: invalidatable() },
      }),
      user: {
        blocks: {
          block: {
            useMutation: (options: typeof mockBlockOptions) => {
              Object.assign(mockBlockOptions, options);
              return { mutate: mockBlock, isPending: false };
            },
          },
        },
        reports: {
          create: {
            useMutation: (options: typeof mockReportOptions) => {
              Object.assign(mockReportOptions, options);
              return { mutate: mockReport, isPending: false };
            },
          },
        },
      },
    },
  };
});

jest.mock("react-toastify/unstyled", () =>
  require("../../testing/toastStub").buildToastMock(),
);
const mockToast = toastSpies();

// `MenuItems anchor` positions through Floating UI, which observes the
// trigger once the menu opens. jsdom does no layout, so an inert stand-in is
// enough - the same one `UserActionsMenu.test.tsx` installs.
(global as { ResizeObserver: unknown }).ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

/*
 * Fixed instants, midday UTC, as `BlockedUsersSection.test.tsx` uses: the
 * rendered date is asserted and `format` is local-time, so midday keeps the
 * calendar day the same in both timezones CI runs under.
 */
const TAYLOR = {
  userId: "user-taylor",
  name: "Taylor",
  endedAt: new Date("2026-03-04T12:00:00.000Z"),
  kind: "CARPOOLED" as const,
};
const JORDAN = {
  userId: "user-jordan",
  name: "Jordan",
  endedAt: new Date("2025-11-19T12:00:00.000Z"),
  kind: "CARPOOLED" as const,
};
/** Someone the reader only ever messaged, whose request was deleted. */
const RILEY = {
  userId: "user-riley",
  name: "Riley",
  endedAt: new Date("2026-01-08T12:00:00.000Z"),
  kind: "MESSAGED" as const,
};

// The app's own query defaults, as `ReportsFiledSection.test.tsx` uses them:
// `requireActual` because the mock above has replaced the module. The retry
// rule is what lets the failure case settle in one attempt rather than four.
const { defaultQueryOptions } = jest.requireActual("../../utils/trpc");

/**
 * A rejection the app's retry policy gives up on at once, so the error state
 * is reached under the real policy rather than a disabled one. `UNAUTHORIZED`
 * is what this query really fails with when a session lapses underneath it.
 */
const failWith = (code: string) => () => {
  throw Object.assign(new Error("nope"), { data: { code } });
};

const renderSection = () =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: defaultQueryOptions } })
      }
    >
      <PastConnectionsSection />
    </QueryClientProvider>,
  );

/** Renders the section and waits for its rows. */
const renderRows = async () => {
  renderSection();
  return within(await screen.findByRole("list")).getAllByRole("listitem");
};

beforeEach(() => {
  jest.clearAllMocks();
  mockNextResult = () => [];
});

const openMenu = async (
  user: ReturnType<typeof userEvent.setup>,
  name: string,
) => {
  await user.click(
    screen.getByRole("button", { name: `More actions for ${name}` }),
  );
};

describe("PastConnectionsSection", () => {
  it("shows a spinner, not the empty note, while the list loads", () => {
    mockNextResult = () => new Promise<never>(() => undefined) as never;
    renderSection();

    expect(screen.getByText("Loading...")).toBeInTheDocument();
    expect(
      screen.queryByText("You haven't connected with anyone yet."),
    ).not.toBeInTheDocument();
  });

  it("says so when there are no past connections", async () => {
    renderSection();

    expect(
      screen.getByRole("heading", { name: "People You've Connected With" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText("You haven't connected with anyone yet."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
  });

  it("reports a failed load as a failure with a retry, not as an empty list", async () => {
    mockNextResult = failWith("UNAUTHORIZED");
    renderSection();

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(
      screen.queryByText("You haven't connected with anyone yet."),
    ).not.toBeInTheDocument();

    const queryFn = trpcSpies("user.pastConnections.me").queryFn;
    expect(queryFn).toHaveBeenCalledTimes(1);
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: /try again|retry/i }));
    await waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));
  });

  it("lists each former groupmate with the date and their own actions menu", async () => {
    mockNextResult = () => [TAYLOR, JORDAN];

    const rows = await renderRows();
    expect(rows.map((row) => row.textContent)).toEqual([
      "TaylorCarpooled until Mar 04 2026",
      "JordanCarpooled until Nov 19 2025",
    ]);

    expect(
      screen.getByRole("button", { name: "More actions for Taylor" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "More actions for Jordan" }),
    ).toBeInTheDocument();
  });

  /*
   * SCRUM-676. The two kinds are labelled apart because they describe
   * different relationships: telling someone they carpooled with a person they
   * only exchanged messages with would be a claim about a shared ride that
   * never happened, and the reader is about to decide whether to report that
   * person.
   */
  it("labels a messaged-only counterpart as messaged, not carpooled", async () => {
    mockNextResult = () => [RILEY];

    const rows = await renderRows();
    expect(rows.map((row) => row.textContent)).toEqual([
      "RileyMessaged until Jan 08 2026",
    ]);
  });

  it("gives a messaged-only counterpart the same actions menu", async () => {
    // The whole point of the ticket: a counterpart who was only ever messaged
    // is reportable and blockable on exactly the same terms as one who was
    // carpooled with.
    mockNextResult = () => [RILEY];
    renderSection();

    expect(
      await screen.findByRole("button", { name: "More actions for Riley" }),
    ).toBeInTheDocument();
  });

  it("renders both kinds in one list, in the order given", async () => {
    // One list, not two sections. The server has already merged and ordered
    // them; the component does not re-sort or re-group.
    mockNextResult = () => [TAYLOR, RILEY, JORDAN];

    const rows = await renderRows();
    expect(rows.map((row) => row.textContent)).toEqual([
      "TaylorCarpooled until Mar 04 2026",
      "RileyMessaged until Jan 08 2026",
      "JordanCarpooled until Nov 19 2025",
    ]);
  });

  /*
   * The machine-readable instant, asserted separately from the visible text:
   * the two carry different things, and `superjson` means `endedAt` arrives as
   * a real `Date` rather than a string to reparse.
   */
  it("carries the end date as a machine-readable instant", async () => {
    mockNextResult = () => [TAYLOR];

    const [row] = await renderRows();
    expect(within(row!).getByText(/^Carpooled until/)).toHaveAttribute(
      "datetime",
      TAYLOR.endedAt.toISOString(),
    );
  });

  it("offers Report and Block for a former groupmate", async () => {
    mockNextResult = () => [TAYLOR];
    await renderRows();
    const user = userEvent.setup();

    await openMenu(user, "Taylor");

    expect(
      await screen.findByRole("menuitem", { name: "Report" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Block" })).toBeInTheDocument();
  });

  /**
   * A past connection can also be a *current* groupmate: two people carpool,
   * part, and later form a new group. `applyBlock` refuses that with
   * `BLOCK_GROUP_MEMBER_MESSAGE`, and the refusal must not cost the reader the
   * row - they may still want to report, and the list is a record of history
   * rather than of who is currently blockable.
   */
  it("keeps the row and the menu when a block is refused", async () => {
    mockNextResult = () => [TAYLOR];
    await renderRows();
    const user = userEvent.setup();

    await openMenu(user, "Taylor");
    await user.click(await screen.findByRole("menuitem", { name: "Block" }));
    // Scoped to the dialog: its confirm button is labelled "Block" too, and
    // the heading is what distinguishes the two.
    const dialog = await screen.findByRole("dialog", {
      name: "Block Taylor?",
    });
    await user.click(within(dialog).getByRole("button", { name: "Block" }));

    act(() => {
      mockBlockOptions.onError?.({ message: BLOCK_GROUP_MEMBER_MESSAGE });
    });

    expect(mockToast.error).toHaveBeenCalledWith(BLOCK_GROUP_MEMBER_MESSAGE);
    expect(
      within(screen.getByRole("list")).getAllByRole("listitem"),
    ).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: "More actions for Taylor" }),
    ).toBeInTheDocument();
  });

  /**
   * The note quotes the retention window as a number of months, and the
   * component hardcodes it rather than importing `PAIRING_RETENTION_MONTHS` -
   * that module pulls `@prisma/client` in for `Role`, which has no business
   * in a client bundle. The constant is imported *here* instead, where the
   * bundle does not matter, so a change to the retention policy fails this
   * test rather than quietly leaving the screen telling users the wrong
   * number.
   */
  it("quotes the retention window the server actually applies", () => {
    renderSection();

    expect(
      screen.getByText(
        new RegExp(`in the last ${PAIRING_RETENTION_MONTHS} months`),
      ),
    ).toBeInTheDocument();
  });

  /*
   * The note quotes **one** number for both kinds of connection, which is
   * only honest while the two records keep the same window. They are separate
   * constants on purpose - SCRUM-676 chose the same twelve months as
   * SCRUM-636 rather than importing it, so that shortening one cannot
   * silently shorten the other - and this is what notices if they diverge.
   * If they ever do, the note needs two numbers, not one.
   */
  it("is only telling the truth while both windows are the same length", () => {
    expect(CONTACT_RETENTION_MONTHS).toBe(PAIRING_RETENTION_MONTHS);
  });

  it("keeps the row when a report fails", async () => {
    mockNextResult = () => [TAYLOR, JORDAN];
    await renderRows();

    act(() => {
      mockReportOptions.onError?.({ message: "Something went wrong." });
    });

    await waitFor(() =>
      expect(
        within(screen.getByRole("list")).getAllByRole("listitem"),
      ).toHaveLength(2),
    );
  });
});
