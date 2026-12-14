import { act, renderHook, waitFor } from "@testing-library/react";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import type { NextRouter } from "next/router";
import type { ReactNode } from "react";
import { useEditUserMutation } from "./updateUser";
import { useTRPC } from "../trpc";
import { trpcSpies } from "../../testing/trpcHarness";

/**
 * What a successful profile save does to the cache, through `useTRPC()`
 * (SCRUM-855).
 *
 * **Why the refetch is pinned.** Both `/profile` and `/profile/setup` read the
 * user from `user.me`, and `/profile` resets its form from whatever that query
 * holds. A save that is stored but never re-read leaves the page comparing the
 * edited form against the pre-save row, so the unsaved-changes guard stays
 * armed for good - the SCRUM-662 defect. Under the classic harness that
 * refetch was an inert spy and could not fail a test; here it reaches a real
 * `QueryClient`, so deleting it does.
 *
 * **Awaited before `onComplete`.** `/profile` clears its saving state in
 * `onComplete`, and the page must not leave that state until it holds the row
 * it just wrote.
 */

jest.mock("react-toastify/unstyled", () =>
  require("../../testing/toastStub").buildToastMock(),
);

/** The row the next `user.me` fetch returns; a save advances it. */
let storedName = "Before";
const editFn = jest.fn(async () => {
  storedName = "After";
  return {};
});

jest.mock("../trpc", () =>
  require("../../testing/trpcHarness").buildTrpcMock({
    "user.me": { query: async () => ({ preferredName: storedName }) },
    "user.edit": { mutation: () => editFn() },
  }),
);

const router = { push: jest.fn(async () => true) } as unknown as NextRouter;

/**
 * `user.me` mounted the way the profile pages mount it, beside the hook under
 * test, so the refetch is observed through the cache the page reads.
 */
const useSaveAndMe = (onComplete: () => void, pushMap: boolean) => {
  const trpc = useTRPC();
  const me = useQuery(trpc.user.me.queryOptions());
  const mutation = useEditUserMutation(router, onComplete, pushMap);
  return { me, mutation };
};

const newClient = () =>
  new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

const renderSave = (
  onComplete: () => void,
  pushMap = false,
  client = newClient(),
) => {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useSaveAndMe(onComplete, pushMap), { wrapper });
};

/**
 * What the cache holds for `user.me` right now, read straight off the
 * `QueryClient` rather than through a rendered result, which only catches up
 * on the next render. Found by tRPC's path prefix, `[["user", "me"]]`.
 */
const cachedName = (client: QueryClient) =>
  client.getQueryCache().find<{ preferredName: string }>({
    queryKey: [["user", "me"]],
    exact: false,
  })?.state.data?.preferredName;

beforeEach(() => {
  storedName = "Before";
  editFn.mockClear();
  trpcSpies("user.me").queryFn.mockClear();
  (router.push as jest.Mock).mockClear();
});

describe("useEditUserMutation", () => {
  it("refetches user.me after a save, so the page holds the row it wrote", async () => {
    const onComplete = jest.fn();
    const { result } = renderSave(onComplete);
    await waitFor(() =>
      expect(result.current.me.data?.preferredName).toBe("Before"),
    );
    const meQueryFn = trpcSpies("user.me").queryFn;
    expect(meQueryFn).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.mutation.mutateAsync({} as never);
    });

    expect(editFn).toHaveBeenCalledTimes(1);
    expect(meQueryFn).toHaveBeenCalledTimes(2);
    await waitFor(() =>
      expect(result.current.me.data?.preferredName).toBe("After"),
    );
  });

  it("holds onComplete until the refetched row is in the cache", async () => {
    const client = newClient();
    let nameAtComplete: string | undefined;
    const { result } = renderSave(
      () => {
        nameAtComplete = cachedName(client);
      },
      false,
      client,
    );
    await waitFor(() => expect(cachedName(client)).toBe("Before"));

    await act(async () => {
      await result.current.mutation.mutateAsync({} as never);
    });

    expect(nameAtComplete).toBe("After");
  });

  it("goes to the map and then completes, when asked to", async () => {
    const onComplete = jest.fn();
    const { result } = renderSave(onComplete, true);
    await waitFor(() => expect(result.current.me.isSuccess).toBe(true));

    await act(async () => {
      await result.current.mutation.mutateAsync({} as never);
    });

    expect(router.push).toHaveBeenCalledWith("/");
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(trpcSpies("user.me").queryFn).toHaveBeenCalledTimes(2);
  });
});
