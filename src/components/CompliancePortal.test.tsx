/**
 * The Terms and Conditions gate, and whether assistive technology can see it.
 *
 * `aria-hidden` applies to the whole subtree and no descendant can opt back
 * in, so the backdrop and the `Dialog.Panel` must never share one wrapping
 * element carrying it - that would remove every control in the dialog from
 * the accessibility tree while it still renders, is still visible, and is
 * still clickable with a mouse.
 *
 * That matters more here than anywhere else in the app: this dialog is
 * rendered over everything for any user who has not accepted the terms, its
 * `onClose` is a deliberate no-op, and "I Agree" is the only way past it. A
 * screen-reader user excluded from it would have no announced exit.
 *
 * **What makes these tests work at all**: Testing Library resolves `*ByRole`
 * against the accessibility tree, so `getByRole` *without* `{ hidden: true }`
 * would fail if `aria-hidden` ever applied here, for markup that is
 * byte-identical to `getByText` either way. That difference is the whole
 * assertion - a `getByText` here would pass regardless.
 *
 * The backdrop assertions are not decoration. Deleting `aria-hidden` outright
 * would also make the role queries pass, so the invariant needs pinning from
 * both sides: the panel reachable, the blur layer still hidden.
 *
 * jsdom computes no layout and no `backdrop-filter`, so the blur is asserted as
 * the class that produces it and nothing more. See `src/testing/viewport.ts`.
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { ComplianceModal } from "./CompliancePortal";
import { useTRPC } from "../utils/trpc";
import { trpcSpies } from "../testing/trpcHarness";

// `utils/mixpanel` initialises the SDK at module scope from `browserEnv`, which
// `envsafe` validates on import - so importing it for real would make this file
// depend on the environment rather than on the component.
jest.mock("../utils/mixpanel", () => ({
  trackEvent: jest.fn(),
}));

/**
 * `acceptTerms` is a real mutation that resolves, and `user.me` a real query,
 * for the one case below that clicks "I Agree". The accessibility cases never
 * click, so neither fires for them.
 *
 * The component itself never queries `user.me`; `MeObserver` below stands in
 * for `ComplianceGate`, which does.
 */
jest.mock("../utils/trpc", () =>
  require("../testing/trpcHarness").buildTrpcMock({
    "user.acceptTerms": { mutation: async () => undefined },
    "user.me": { query: async () => ({ licenseSigned: false }) },
  }),
);

/** Every ancestor of `element` up to `<body>`, nearest first. */
const ancestorsOf = (element: HTMLElement): HTMLElement[] => {
  const chain: HTMLElement[] = [];

  for (
    let node = element.parentElement;
    node && node !== document.body;
    node = node.parentElement
  ) {
    chain.push(node);
  }

  return chain;
};

/**
 * A real `QueryClientProvider`, which `useQueryClient()`, `useMutation` and the
 * harness's `useTRPC()` all require: each throws outside one, as the real
 * hooks do, so a component rendered without one fails here the way it would
 * in the app rather than silently working. `ComplianceGate` mounts this dialog
 * inside `_app`'s provider, so this is the real shape.
 */
const renderModal = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ComplianceModal />
    </QueryClientProvider>,
  );

describe("the compliance gate's accessibility tree", () => {
  it("offers 'I Agree' as a button to assistive technology", () => {
    renderModal();

    // No `{ hidden: true }`, deliberately. This is the query that failed.
    expect(screen.getByRole("button", { name: "I Agree" })).toBeInTheDocument();
  });

  it("announces the dialog's title", () => {
    renderModal();

    expect(
      screen.getByRole("heading", { name: "Carpool Terms and Conditions" }),
    ).toBeInTheDocument();
  });

  it("puts no aria-hidden on any ancestor of the panel", () => {
    renderModal();

    const hiddenAncestors = ancestorsOf(
      screen.getByRole("button", { name: "I Agree" }),
    ).filter((node) => node.getAttribute("aria-hidden") === "true");

    expect(hiddenAncestors).toHaveLength(0);
  });

  /**
   * The other half of the pin. The backdrop is genuinely decorative and has to
   * stay out of the accessibility tree; a fix that simply deleted the attribute
   * would satisfy every assertion above and fail this one.
   */
  it("keeps the backdrop hidden, and still blurring", () => {
    const { baseElement } = renderModal();

    // Selected by the class that draws the blur rather than by `aria-hidden`,
    // for two reasons. It keeps "the blur still exists" and "the blur is
    // hidden" as two separate claims instead of assuming one from the other,
    // and `[aria-hidden="true"]` alone does not identify this element -
    // Headless UI marks internal nodes of its own with it, and that is what
    // the first version of this query returned.
    const backdrops = baseElement.querySelectorAll(".backdrop-blur-xs");

    expect(backdrops).toHaveLength(1);
    expect(backdrops[0]).toHaveAttribute("aria-hidden", "true");
    // A sibling of the panel rather than its ancestor: what breaks the dialog
    // is the containment, not the attribute.
    expect(backdrops[0]).not.toContainElement(
      screen.getByRole("button", { name: "I Agree" }),
    );
  });
});

/**
 * `user.me` mounted the way `ComplianceGate` mounts it, built through
 * `useTRPC()` so it shares the cache key the dialog's invalidation targets.
 */
const MeObserver = () => {
  const trpc = useTRPC();
  useQuery(trpc.user.me.queryOptions());
  return null;
};

describe("accepting the terms", () => {
  /**
   * The only way this dialog leaves the screen. It holds no open state of its
   * own; `ComplianceGate` unmounts it once `user.me` comes back accepted, so an
   * acceptance that is stored but never invalidates `user.me` leaves the user
   * behind a dialog they have already agreed to.
   */
  it("refetches user.me once the acceptance is stored", async () => {
    const meQueryFn = trpcSpies("user.me").queryFn;
    meQueryFn.mockClear();
    trpcSpies("user.acceptTerms").mutationFn.mockClear();

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <MeObserver />
        <ComplianceModal />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(meQueryFn).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "I Agree" }));

    await waitFor(() =>
      expect(trpcSpies("user.acceptTerms").mutationFn).toHaveBeenCalledTimes(1),
    );
    await waitFor(() => expect(meQueryFn).toHaveBeenCalledTimes(2));
  });
});
