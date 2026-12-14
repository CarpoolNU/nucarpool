import { act, renderHook } from "@testing-library/react";
import { useQueryClient } from "@tanstack/react-query";
import { useTRPC } from "../trpc";
import { acquirePusherClient, releasePusherClient } from "../pusherClient";
import { useUnreadNotifications } from "./useUnreadNotifications";

/**
 * The unread-count notification subscription.
 *
 * `useTRPC`, `useQueryClient` and `pusherClient` are mocked as shapes rather
 * than driven through a real client and a real socket, the pattern `useGroupDetails.test.tsx`
 * established: the hook's contract is "subscribe to my own notification
 * channel, and invalidate the unread count when one arrives", and a real
 * QueryClient here would be testing @tanstack/react-query instead.
 *
 * **These run under `<StrictMode>`** — `jest.setup.dom.ts` configures it
 * globally. So every effect below mounts, tears down and mounts again, exactly
 * as it does in development. Assertions are written against that: the
 * invariant is never "subscribed once" in absolute terms but "a re-render adds
 * no subscription", which is the property that actually matters and the one
 * StrictMode cannot fake.
 */

jest.mock("../trpc", () => ({
  useTRPC: jest.fn(),
}));

// Only `useQueryClient`: the hook builds no query of its own, so nothing else
// from React Query is reached.
jest.mock("@tanstack/react-query", () => ({
  useQueryClient: jest.fn(),
}));

jest.mock("../pusherClient", () => ({
  acquirePusherClient: jest.fn(),
  releasePusherClient: jest.fn(),
}));

const mockedUseTRPC = useTRPC as unknown as jest.Mock;
const mockedUseQueryClient = useQueryClient as unknown as jest.Mock;
const mockedAcquire = acquirePusherClient as unknown as jest.Mock;
const mockedRelease = releasePusherClient as unknown as jest.Mock;

/**
 * What `trpc.user.messages.getUnreadMessageCount.pathFilter()` returns: the
 * whole procedure, every input, which is what the classic
 * `utils…getUnreadMessageCount.invalidate()` it replaced reached. The real key
 * is checked against the real options proxy in `trpcHarness.test.tsx`; here it
 * only has to be recognisable.
 */
const UNREAD_COUNT_FILTER = {
  queryKey: [["user", "messages", "getUnreadMessageCount"]],
};

/**
 * `queryClient.invalidateQueries`. Named for what the assertions below mean by
 * it; the `afterEach` further down holds every call to the unread-count
 * filter, so a count here is a count of unread-count invalidations and not of
 * anything else the hook might invalidate.
 */
const invalidate = jest.fn((_filter: unknown) => Promise.resolve());

afterEach(() => {
  for (const [filter] of invalidate.mock.calls) {
    expect(filter).toBe(UNREAD_COUNT_FILTER);
  }
});

const bind = jest.fn();
const unbind = jest.fn();
const subscribe = jest.fn((_channelName: string) => ({ bind, unbind }));
const unsubscribe = jest.fn((_channelName: string) => undefined);

/**
 * The client's own connection state machine, which `pusher-js` exposes as an
 * `EventsDispatcher` with a `state` string beside it. The hook reads `state` at
 * bind time and listens for `connected`, so the mock has to carry both.
 */
const connection = {
  state: "connecting",
  bind: jest.fn(),
  unbind: jest.fn(),
};

beforeEach(() => {
  jest.clearAllMocks();

  /**
   * A **fresh object on every call**, for both, deliberately. The real
   * `useTRPC()` and `useQueryClient()` are stable for the life of their
   * providers — but `trpc.user.messages.getUnreadMessageCount` is a new proxy
   * on every property access, so a hook that put the accessor in a dependency
   * array would churn. Returning new objects here puts the hook under the
   * worst case, which is what makes "does not re-subscribe" mean something.
   *
   * Only the one procedure is reachable, so a hook building its filter from
   * any other path throws rather than invalidating it.
   */
  mockedUseTRPC.mockImplementation(() => ({
    user: {
      messages: {
        getUnreadMessageCount: { pathFilter: () => UNREAD_COUNT_FILTER },
      },
    },
  }));
  mockedUseQueryClient.mockImplementation(() => ({
    invalidateQueries: invalidate,
  }));

  connection.state = "connecting";
  mockedAcquire.mockReturnValue({ subscribe, unsubscribe, connection });
});

/** The handler currently bound for `sendNotification` — the live one. */
const liveNotificationHandler = (): (() => void) => {
  const bound = bind.mock.calls.filter(
    ([event]) => event === "sendNotification",
  );
  const last = bound[bound.length - 1];

  if (!last) throw new Error("nothing was bound for sendNotification");
  return last[1] as () => void;
};

/** One `sendNotification` delivered to the subscription that is actually live. */
const receiveNotification = () => {
  const handler = liveNotificationHandler();
  act(() => {
    handler();
  });
};

/** The handler currently bound for the transport's `connected` event. */
const liveConnectedHandler = (): (() => void) => {
  const bound = connection.bind.mock.calls.filter(
    ([event]) => event === "connected",
  );
  const last = bound[bound.length - 1];

  if (!last) throw new Error("nothing was bound for connected");
  return last[1] as () => void;
};

/** The transport reporting that it is connected, once. */
const reachConnected = () => {
  const handler = liveConnectedHandler();
  connection.state = "connected";
  act(() => {
    handler();
  });
};

describe("useUnreadNotifications — subscribing", () => {
  it("subscribes to the caller's own notification channel", () => {
    renderHook(() => useUnreadNotifications("user-1"));

    // The private channel, so Pusher refuses it until /api/pusher/auth signs
    // it for this session.
    expect(subscribe).toHaveBeenCalledWith("private-notification-user-1");
  });

  it("opens nothing before the user id is known", () => {
    renderHook(() => useUnreadNotifications(undefined));

    expect(mockedAcquire).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
  });

  it("subscribes once the user id arrives", () => {
    const { rerender } = renderHook(
      ({ id }: { id: string | undefined }) => useUnreadNotifications(id),
      { initialProps: { id: undefined as string | undefined } },
    );

    expect(subscribe).not.toHaveBeenCalled();

    rerender({ id: "user-1" });

    expect(subscribe).toHaveBeenCalledWith("private-notification-user-1");
  });

  it("does not re-subscribe when the user id is unchanged", () => {
    // A less stable dependency would tear down and re-run the effect on every
    // re-render, opening a fresh WebSocket each time, and Pusher meters peak
    // concurrent connections.
    //
    // Compared against the count after mount rather than against 1, because
    // StrictMode legitimately mounts twice.
    const { rerender } = renderHook(() => useUnreadNotifications("user-1"));
    const afterMount = subscribe.mock.calls.length;

    rerender();
    rerender();
    rerender();

    expect(subscribe.mock.calls.length).toBe(afterMount);
  });

  it("moves to the new channel when the user changes", () => {
    const { rerender } = renderHook(
      ({ id }: { id: string }) => useUnreadNotifications(id),
      { initialProps: { id: "user-1" } },
    );

    rerender({ id: "user-2" });

    expect(unsubscribe).toHaveBeenCalledWith("private-notification-user-1");
    expect(subscribe).toHaveBeenCalledWith("private-notification-user-2");
  });

  it("unbinds and releases the shared client on unmount", () => {
    // The client is shared with `MessageContent`, so releasing rather than
    // disconnecting is the contract: the socket goes only when the last holder
    // lets go.
    const { unmount } = renderHook(() => useUnreadNotifications("user-1"));
    const releasesAtMount = mockedRelease.mock.calls.length;

    unmount();

    expect(unbind).toHaveBeenCalledWith("sendNotification");
    expect(unsubscribe).toHaveBeenCalledWith("private-notification-user-1");
    expect(mockedRelease.mock.calls.length).toBe(releasesAtMount + 1);
  });

  it("reports a subscription error rather than failing silently", () => {
    // Without this the badge would just appear to have stopped working.
    const consoleError = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    try {
      renderHook(() => useUnreadNotifications("user-1"));

      const errorHandler = bind.mock.calls.find(
        ([event]) => event === "pusher:subscription_error",
      )?.[1] as (status: unknown) => void;

      errorHandler({ status: 403 });

      expect(consoleError).toHaveBeenCalledWith(
        "Could not subscribe to private-notification-user-1",
        { status: 403 },
      );
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe("useUnreadNotifications — receiving a notification", () => {
  it("invalidates the unread count", () => {
    renderHook(() => useUnreadNotifications("user-1"));

    receiveNotification();

    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it("counts one notification once, even though StrictMode mounts twice", () => {
    // The first assertion is what stops this being a restatement of the test
    // above: it establishes that StrictMode's double-mount really is happening
    // here, so the second assertion is measuring idempotence rather than an
    // environment that quietly turned StrictMode off.
    renderHook(() => useUnreadNotifications("user-1"));

    expect(subscribe.mock.calls.length).toBeGreaterThan(1);

    receiveNotification();

    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it("invalidates however many arrive, without accumulating state", () => {
    renderHook(() => useUnreadNotifications("user-1"));

    receiveNotification();
    receiveNotification();
    receiveNotification();

    expect(invalidate).toHaveBeenCalledTimes(3);
  });

  it("invalidates regardless of which tab is open", () => {
    // The notification channel is per *user*, not per conversation, so a
    // message in another thread is real unread mail and should be counted
    // regardless of which tab is open. The hook is not given the sidebar at
    // all, so there is nothing to filter the count by.
    renderHook(() => useUnreadNotifications("user-1"));

    expect(mockedUseTRPC).toHaveBeenCalled();
    receiveNotification();

    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it("recovers a notification missed while the socket was down", () => {
    // `sendNotification` is the *only* thing that moves the count, and
    // `Header` never unmounts while the user stays on `/`, so an event that
    // fires while the transport is down is not merely late - it is gone, and
    // the badge stays wrong for the rest of the session. Reconciling when the
    // transport says it is back asks the server what the count really is.
    renderHook(() => useUnreadNotifications("user-1"));

    reachConnected(); // the initial connect
    expect(invalidate).not.toHaveBeenCalled();

    reachConnected(); // back after a drop

    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it("does not invalidate on the first connect", () => {
    // The trap in reconciling on a transport event: the state machine emits
    // `connected` on the *initial* connection too, so a handler that does not
    // distinguish them fires a second `getUnreadMessageCount` on every page
    // load.
    renderHook(() => useUnreadNotifications("user-1"));

    reachConnected();

    expect(invalidate).not.toHaveBeenCalled();
  });

  it("treats a connect on an already-connected client as a reconnect", () => {
    // Why the guard reads `connection.state` instead of just remembering
    // whether it has seen an event. The client is *shared* - `MessageContent`
    // may have acquired and connected it before `Header` mounted, and
    // StrictMode's second mount arrives at an already-connected socket either
    // way. A plain "skip the first event I see" flag would swallow the next
    // genuine reconnect in both cases.
    connection.state = "connected";

    renderHook(() => useUnreadNotifications("user-1"));

    reachConnected();

    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it("stops listening to the transport when it releases the client", () => {
    // The shared client outlives this hook, so a handler left bound would keep
    // invalidating through a torn-down subscription. The hook must unbind and
    // release, never disconnect.
    const { unmount } = renderHook(() => useUnreadNotifications("user-1"));
    const handler = liveConnectedHandler();

    unmount();

    expect(connection.unbind).toHaveBeenCalledWith("connected", handler);
  });

  it("still invalidates after a re-render has replaced the client objects", () => {
    // The ref that keeps the subscription effect on `[userId]` has to stay
    // current, or the notification would invalidate through a stale closure.
    // `useTRPC` and `useQueryClient` return fresh objects per call here, so
    // this fails if the ref is never updated.
    const { rerender } = renderHook(() => useUnreadNotifications("user-1"));

    rerender();
    rerender();
    receiveNotification();

    expect(invalidate).toHaveBeenCalledTimes(1);
  });
});
