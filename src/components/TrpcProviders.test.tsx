/**
 * What SCRUM-850's incremental migration rests on: the classic hooks and the
 * new `useTRPC()` proxy, mounted by `TrpcProviders`, reach **one** cache
 * through **one** client.
 *
 * Nothing here mocks `utils/trpc`. Every assertion runs through the real
 * providers, the real `createTRPCReact` utils and the real options proxy,
 * because the property under test is that two independently written
 * integrations agree. A fake of either one would agree with itself.
 *
 * No request is sent. Each case reads and writes the cache directly, which is
 * the part a migrated component and an unmigrated one actually share. A key
 * that differed between the integrations, or a second `QueryClient`, would
 * make a value written through one invisible to the other - and in the app,
 * an invalidation from a migrated component would miss the classic query
 * showing the same data.
 */

import { render } from "@testing-library/react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { getUntypedClient } from "@trpc/client";
import { TrpcProviders } from "./TrpcProviders";
import {
  defaultQueryOptions,
  trpc,
  useTRPC,
  useTRPCClient,
} from "../utils/trpc";

type Captured = {
  queryClient: QueryClient;
  utils: ReturnType<typeof trpc.useUtils>;
  options: ReturnType<typeof useTRPC>;
  trpcClient: ReturnType<typeof useTRPCClient>;
};

/** Renders the providers and hands back what each integration sees. */
const mount = (): Captured => {
  let captured: Captured | undefined;

  const Probe = () => {
    captured = {
      queryClient: useQueryClient(),
      utils: trpc.useUtils(),
      options: useTRPC(),
      trpcClient: useTRPCClient(),
    };
    return null;
  };

  render(
    <TrpcProviders>
      <Probe />
    </TrpcProviders>,
  );

  if (!captured) {
    throw new Error("the probe never rendered inside TrpcProviders");
  }
  return captured;
};

describe("TrpcProviders", () => {
  it("gives both integrations the same tRPC client", () => {
    // Compared beneath the proxies: the classic utils wrap the client they
    // are given in a fresh typed proxy, so the two wrappers are never the
    // same object even when the client under them is.
    const { utils, trpcClient } = mount();

    expect(getUntypedClient(utils.client)).toBe(getUntypedClient(trpcClient));
  });

  it("shares a value the classic hooks write with the new proxy", () => {
    const { utils, options, queryClient } = mount();
    const me = { id: "user-1" };

    utils.user.me.setData(undefined, me as never);

    expect(queryClient.getQueryData(options.user.me.queryKey())).toBe(me);
  });

  it("shares a value the new proxy writes with the classic hooks", () => {
    const { utils, options, queryClient } = mount();
    const input = { handle: "someone" };
    const profile = { handle: "someone" };

    queryClient.setQueryData(
      options.community.profiles.byHandle.queryKey(input),
      profile as never,
    );

    expect(utils.community.profiles.byHandle.getData(input)).toBe(profile);
  });

  it("lets a new-style filter invalidate a query the classic hooks cached", () => {
    // The direction the migration leans on most: a migrated component's
    // `invalidateQueries(trpc.x.queryFilter())` has to reach the classic
    // `trpc.x.useQuery()` still rendering the same data elsewhere.
    const { utils, options, queryClient } = mount();
    utils.user.me.setData(undefined, { id: "user-1" } as never);
    const key = options.user.me.queryKey();

    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);

    void queryClient.invalidateQueries(options.user.me.queryFilter());

    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it("builds the shared QueryClient from the app's query defaults", () => {
    // `trpc.focusPolicy.test.tsx` exercises what these defaults do; this
    // pins that the client the app actually mounts is the one built from
    // them, which that file cannot see.
    const { queryClient } = mount();
    const queries = queryClient.getDefaultOptions().queries;

    expect(queries?.retry).toBe(defaultQueryOptions.retry);
    expect(queries?.refetchOnMount).toBe(false);
    expect(queries?.refetchOnWindowFocus).toBe(false);
  });

  it("gives each mount its own clients", () => {
    // `withTRPC` held its clients in `useState`, so two renders of the app -
    // two server requests - never shared a cache. Module-scope clients would
    // leak one request's data into the next.
    const first = mount();
    const second = mount();

    expect(second.queryClient).not.toBe(first.queryClient);
    expect(second.trpcClient).not.toBe(first.trpcClient);
  });
});
