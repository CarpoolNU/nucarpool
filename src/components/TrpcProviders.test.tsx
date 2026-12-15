/**
 * What `TrpcProviders` promises the app: one `QueryClient`, built from the
 * app's query defaults, shared by TanStack's own hooks and the `useTRPC()`
 * options proxy, and a fresh pair of clients per mount.
 *
 * Nothing here mocks `utils/trpc`. Every assertion runs through the real
 * providers and the real options proxy, because the property under test is
 * that the two are wired to each other; a fake of either would agree with
 * itself.
 *
 * No request is sent. The cases read the clients and their defaults directly.
 */

import { render } from "@testing-library/react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { TrpcProviders } from "./TrpcProviders";
import { defaultQueryOptions, useTRPC, useTRPCClient } from "../utils/trpc";

type Captured = {
  queryClient: QueryClient;
  options: ReturnType<typeof useTRPC>;
  trpcClient: ReturnType<typeof useTRPCClient>;
};

/** Renders the providers and hands back what a component inside them sees. */
const mount = (): Captured => {
  let captured: Captured | undefined;

  const Probe = () => {
    captured = {
      queryClient: useQueryClient(),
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
  it("builds the useTRPC() proxy on the QueryClient TanStack's hooks read", () => {
    // The proxy keeps the client it was handed out of sight, but it reads
    // mutation defaults from that client when it builds a mutation's options.
    // A default registered on `useQueryClient()`'s client reaching the
    // proxy's `onSuccess` therefore proves they are the same client; a
    // second `QueryClient` handed to `TRPCProvider` would never see it.
    const { queryClient, options } = mount();
    const onSuccess = jest.fn();
    queryClient.setMutationDefaults(options.user.favorites.edit.mutationKey(), {
      onSuccess,
    });

    const built = options.user.favorites.edit.mutationOptions();
    void built.onSuccess?.(
      undefined as never,
      undefined as never,
      undefined,
      {} as never,
    );

    expect(onSuccess).toHaveBeenCalledTimes(1);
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
