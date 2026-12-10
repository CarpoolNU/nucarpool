import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import AdminAuditLog from "./AdminAuditLog";
import { AdminAuditAction } from "../../server/adminAuditLog";

/**
 * The audit log's list view: `getAuditLog` rows resolved against `getAllUsers`,
 * the same query `UserManagement` already fetches — no denormalized email on
 * `AdminAuditLog` itself. Mocked onto a real React Query, following
 * `UserManagement.test.tsx`'s reasoning: a render-time spy cannot distinguish
 * "never subscribed" from "subscribed but not yet resolved".
 *
 * Every row fixture carries `targetUserId`, because the real `getAuditLog`
 * always does — `null` where the target is a user already.
 */

const auditLogQueryFn = jest.fn();
const usersQueryFn = jest.fn();

jest.mock("../../utils/trpc", () =>
  require("../../testing/trpcHarness").buildTrpcMock({
    "user.admin.getAuditLog": {
      infiniteQuery: (input: unknown, context: { pageParam?: unknown }) =>
        auditLogQueryFn(input, context.pageParam),
    },
    "user.admin.getAllUsers": { query: () => usersQueryFn() },
  }),
);

const withClient = (node: React.ReactNode) => (
  <QueryClientProvider
    client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
  >
    {node}
  </QueryClientProvider>
);

/** A report id and a reported user id, distinguishable by their last 8. */
const REPORT_ID = "clx3k9a0b0000qwertyuiop12";
const REPORTED_USER_ID = "clx3k9a0b0000asdfghjkl345";

const MANAGER = {
  id: "manager-1",
  email: "manager@northeastern.edu",
  permission: "MANAGER",
};

/** One `getAuditLog` page, the shape `useInfiniteQuery`'s `queryFn` resolves. */
const pageOf = (entries: unknown[], nextCursor: string | null = null) => ({
  entries,
  nextCursor,
});

/** A minimal row of one action, for the paging and filter cases. */
const entry = (id: string, action: string) => ({
  id,
  actorId: "manager-1",
  action,
  targetId: "user-2",
  targetUserId: null,
  metadata: null,
  dateCreated: new Date(2026, 8, 1, 10, 30),
});

beforeEach(() => {
  auditLogQueryFn.mockReset();
  usersQueryFn.mockReset();
});

describe("AdminAuditLog", () => {
  it("resolves actor and target ids to the emails getAllUsers already carries", async () => {
    auditLogQueryFn.mockResolvedValue(
      pageOf([
        {
          id: "log-1",
          actorId: "manager-1",
          action: "user.admin.updateUserPermission",
          targetId: "user-2",
          targetUserId: null,
          metadata: JSON.stringify({ permission: "ADMIN" }),
          dateCreated: new Date(2026, 8, 1, 10, 30),
        },
      ]),
    );
    usersQueryFn.mockResolvedValue([
      MANAGER,
      { id: "user-2", email: "target@northeastern.edu", permission: "ADMIN" },
    ]);

    render(withClient(<AdminAuditLog />));

    expect(await screen.findByText("manager@northeastern.edu")).toBeVisible();
    expect(screen.getByText("target@northeastern.edu")).toBeVisible();
  });

  it("words the action and its metadata rather than printing either raw", async () => {
    auditLogQueryFn.mockResolvedValue(
      pageOf([
        {
          id: "log-1",
          actorId: "manager-1",
          action: "user.admin.updateUserPermission",
          targetId: "user-2",
          targetUserId: null,
          metadata: JSON.stringify({ permission: "ADMIN" }),
          dateCreated: new Date(2026, 8, 1, 10, 30),
        },
      ]),
    );
    usersQueryFn.mockResolvedValue([]);

    render(withClient(<AdminAuditLog />));

    expect(
      await screen.findByRole("cell", { name: "Permission changed" }),
    ).toBeVisible();
    expect(screen.getByText("Set to ADMIN")).toBeVisible();
    expect(
      screen.queryByText("user.admin.updateUserPermission"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText('{"permission":"ADMIN"}'),
    ).not.toBeInTheDocument();
  });

  it("names the reported user on a report-resolution row", async () => {
    // `resolveReport` writes a *report* id as `targetId`, so the person the
    // row is about reaches the client as `targetUserId`. Target names them;
    // the report id belongs in Details.
    auditLogQueryFn.mockResolvedValue(
      pageOf([
        {
          id: "log-1",
          actorId: "manager-1",
          action: "user.admin.resolveReport",
          targetId: REPORT_ID,
          targetUserId: REPORTED_USER_ID,
          metadata: JSON.stringify({ status: "REVIEWED" }),
          dateCreated: new Date(2026, 8, 1),
        },
      ]),
    );
    usersQueryFn.mockResolvedValue([
      MANAGER,
      {
        id: REPORTED_USER_ID,
        email: "reported@northeastern.edu",
        permission: "USER",
      },
    ]);

    render(withClient(<AdminAuditLog />));

    expect(await screen.findByText("reported@northeastern.edu")).toBeVisible();
    expect(screen.getByRole("cell", { name: "Report resolved" })).toBeVisible();
    expect(
      screen.getByText("Marked REVIEWED · report …tyuiop12"),
    ).toBeVisible();
    // Neither id is printed in full anywhere in the row's text.
    expect(screen.queryByText(REPORT_ID)).not.toBeInTheDocument();
    expect(screen.queryByText(REPORTED_USER_ID)).not.toBeInTheDocument();
  });

  it("keeps the full report id reachable through the details cell's title", async () => {
    auditLogQueryFn.mockResolvedValue(
      pageOf([
        {
          id: "log-1",
          actorId: "manager-1",
          action: "user.admin.resolveReport",
          targetId: REPORT_ID,
          targetUserId: REPORTED_USER_ID,
          metadata: JSON.stringify({ status: "DISMISSED" }),
          dateCreated: new Date(2026, 8, 1),
        },
      ]),
    );
    usersQueryFn.mockResolvedValue([
      {
        id: REPORTED_USER_ID,
        email: "reported@northeastern.edu",
        permission: "USER",
      },
    ]);

    render(withClient(<AdminAuditLog />));

    expect(await screen.findByTitle(REPORT_ID)).toHaveTextContent(
      "Marked DISMISSED · report …tyuiop12",
    );
  });

  it("marks a reported user getAllUsers cannot name, by their own id", async () => {
    // A deleted or email-less account. The report still names them, so the
    // cell says which user it cannot resolve rather than naming the report.
    auditLogQueryFn.mockResolvedValue(
      pageOf([
        {
          id: "log-1",
          actorId: "manager-1",
          action: "user.admin.resolveReport",
          targetId: REPORT_ID,
          targetUserId: REPORTED_USER_ID,
          metadata: JSON.stringify({ status: "REVIEWED" }),
          dateCreated: new Date(2026, 8, 1),
        },
      ]),
    );
    usersQueryFn.mockResolvedValue([MANAGER]);

    render(withClient(<AdminAuditLog />));

    expect(await screen.findByText("Unknown user (…ghjkl345)")).toBeVisible();
    // The report is still identified, so the row remains traceable.
    expect(
      screen.getByText("Marked REVIEWED · report …tyuiop12"),
    ).toBeVisible();
  });

  it("falls back to the report id when no report survives under the target", async () => {
    auditLogQueryFn.mockResolvedValue(
      pageOf([
        {
          id: "log-1",
          actorId: "manager-1",
          action: "user.admin.resolveReport",
          targetId: REPORT_ID,
          targetUserId: null,
          metadata: null,
          dateCreated: new Date(2026, 8, 1),
        },
      ]),
    );
    usersQueryFn.mockResolvedValue([MANAGER]);

    render(withClient(<AdminAuditLog />));

    expect(await screen.findByText("Report …tyuiop12")).toBeVisible();
    expect(screen.queryByText(REPORT_ID)).not.toBeInTheDocument();
  });

  it("marks an unresolvable user target instead of printing a bare id", async () => {
    auditLogQueryFn.mockResolvedValue(
      pageOf([
        {
          id: "log-1",
          actorId: "deleted-actor",
          action: "user.admin.updateUserPermission",
          targetId: REPORT_ID,
          targetUserId: null,
          metadata: null,
          dateCreated: new Date(2026, 8, 1),
        },
      ]),
    );
    usersQueryFn.mockResolvedValue([]);

    render(withClient(<AdminAuditLog />));

    expect(await screen.findByText("Unknown user (…tyuiop12)")).toBeVisible();
    // Actor is always a user, so it keeps the plain raw-id fallback.
    expect(screen.getByText("deleted-actor")).toBeVisible();
  });

  it("shows an empty-state message rather than a blank table", async () => {
    auditLogQueryFn.mockResolvedValue(pageOf([]));
    usersQueryFn.mockResolvedValue([]);

    render(withClient(<AdminAuditLog />));

    expect(
      await screen.findByText("No admin actions recorded yet."),
    ).toBeVisible();
  });

  it("shows the error state when the audit log fails to load", async () => {
    auditLogQueryFn.mockRejectedValue(new Error("network error"));
    usersQueryFn.mockResolvedValue([]);

    render(withClient(<AdminAuditLog />));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeVisible();
    });
  });
  it("loads an older page on demand instead of stopping at the first", async () => {
    auditLogQueryFn.mockResolvedValueOnce(
      pageOf([entry("log-2", "community.moderation.queue")], "log-2"),
    );
    usersQueryFn.mockResolvedValue([MANAGER]);
    const user = userEvent.setup();

    render(withClient(<AdminAuditLog />));

    expect(await screen.findByText("Load more")).toBeVisible();
    expect(
      screen.queryByRole("cell", { name: "Permission changed" }),
    ).not.toBeInTheDocument();

    auditLogQueryFn.mockResolvedValueOnce(
      pageOf([entry("log-1", "user.admin.updateUserPermission")]),
    );
    await user.click(screen.getByText("Load more"));

    // The older row is appended below the first page, not swapped in for it.
    expect(
      await screen.findByRole("cell", { name: "Permission changed" }),
    ).toBeVisible();
    expect(
      screen.getByRole("cell", { name: "Community queue viewed" }),
    ).toBeVisible();
    expect(auditLogQueryFn).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: undefined }),
      "log-2",
    );
    expect(screen.queryByText("Load more")).not.toBeInTheDocument();
  });

  it("re-queries for one action when the filter changes, defaulting to all", async () => {
    auditLogQueryFn.mockResolvedValue(
      pageOf([entry("log-1", "community.moderation.queue")]),
    );
    usersQueryFn.mockResolvedValue([MANAGER]);
    const user = userEvent.setup();

    render(withClient(<AdminAuditLog />));
    await screen.findByRole("cell", { name: "Community queue viewed" });

    expect(auditLogQueryFn).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: undefined }),
      undefined,
    );

    auditLogQueryFn.mockResolvedValue(pageOf([]));
    await user.selectOptions(
      screen.getByLabelText("Action"),
      "Permission changed",
    );

    await waitFor(() =>
      expect(auditLogQueryFn).toHaveBeenLastCalledWith(
        expect.objectContaining({ action: "user.admin.updateUserPermission" }),
        undefined,
      ),
    );
    // A filtered empty page is not the same claim as an empty log.
    expect(
      await screen.findByText("No entries for this action."),
    ).toBeVisible();
  });

  it("offers every action the log can hold as a filter", async () => {
    auditLogQueryFn.mockResolvedValue(pageOf([]));
    usersQueryFn.mockResolvedValue([]);

    render(withClient(<AdminAuditLog />));

    const select = await screen.findByLabelText("Action");
    const values = Array.from(
      (select as HTMLSelectElement).options,
      (option) => option.value,
    );
    // "All actions" first, then each action the server writes, once each.
    expect(values).toEqual(
      expect.arrayContaining(["", ...Object.values(AdminAuditAction)]),
    );
    expect(values).toHaveLength(Object.values(AdminAuditAction).length + 1);
  });
});
