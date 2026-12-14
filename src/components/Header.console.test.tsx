/**
 * That rendering the mobile header logs nothing.
 *
 * A styled-components prop that only feeds the template needs a `$` prefix.
 * Without one, styled-components v6 treats it as a DOM prop and forwards it
 * to the element, so React receives `active={true}` on a `<button>`,
 * declines to write it, and logs `Received `true` for a non-boolean attribute
 * `active``. Prefixing it marks the prop transient - consumed for the
 * template, never forwarded.
 *
 * ---
 *
 * **Why this is a separate file from `Header.test.tsx`, which already renders
 * at `MOBILE_WIDTH`.** React caches this warning per attribute name in a
 * module-scoped object, so it fires **once** and is then suppressed for the
 * lifetime of the module. Measured, because it decides where the test can live:
 *
 *   render 1 -> 1 warning
 *   render 2 -> 0
 *   render 3 -> 0
 *
 * Jest gives each test *file* a fresh module registry, so the warning is
 * available exactly once per file - to whichever mobile render happens first.
 * `Header.test.tsx` spends that render on its own first assertion, so a spy
 * added anywhere in it would observe an already-suppressed warning and pass
 * even if the `$` prefix regressed away. This file exists so the assertion
 * is the first mobile render in its registry, and so that nothing added to
 * it later can silently consume the one warning it depends on.
 *
 * The bottom bar renders four items, but `active={false}` does not warn at
 * all - only the one active tab passes `true` - and the dedup means even
 * that is once per page load rather than once per render. One warning, not
 * four per render, and not doubled by StrictMode.
 *
 * **Keep this file to one rendering test.** A second one here would be
 * asserting against a suppressed warning and would pass regardless.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { Role, Status } from "@prisma/client";
import Header from "./Header";
import { UserContext } from "../utils/userContext";
import { User } from "../utils/types";
import {
  MOBILE_WIDTH,
  restoreViewportAfterEach,
  setViewportWidth,
} from "../testing/viewport";

/*
 * The same mocks `Header.test.tsx` uses, and for the same reasons - `Header`
 * reaches a router, two tRPC queries, a Pusher subscription and next-auth.
 *
 * The tRPC factory below now delegates to `testing/trpcHarness.ts`, so its
 * *wiring* is shared even though the `jest.mock` call itself cannot be: the
 * call is hoisted per file, so it has to be written out here, but only the spec
 * is. The router, notifications and next-auth factories stay copies; the
 * subject here is narrow enough that they are cheap.
 */
jest.mock("next/router", () =>
  require("../testing/nextRouterStub").buildRouterMock(),
);

/*
 * Both queries `Header`'s tree reaches, declared `inertQuery` - a literal
 * result, no fetch, no state machine. Deliberately the lowest fidelity the
 * harness offers, because the assertion below is that *nothing* was logged:
 * a query that resolved would put a state update after the one render this
 * file is allowed to make, and React Query logs its own failures through
 * `console.error`. Neither belongs in the subject here.
 *
 * `realTimeQueryOptions` is exported because `Header` imports it by name
 * alongside `trpc` and spreads it into the unread-count query.
 */
jest.mock("../utils/trpc", () =>
  require("../testing/trpcHarness").buildTrpcMock(
    {
      "user.messages.getUnreadMessageCount": { inertQuery: true },
      "user.getPresignedDownloadUrl": { inertQuery: true },
    },
    { realTimeQueryOptions: {} },
  ),
);

jest.mock("../utils/messages/useUnreadNotifications", () => ({
  useUnreadNotifications: () => undefined,
}));

jest.mock("next-auth/react", () =>
  require("../testing/nextAuthStub").buildNextAuthMock({
    status: "unauthenticated",
  }),
);

restoreViewportAfterEach();

const VIEWER = {
  id: "viewer-1",
  role: Role.RIDER,
  status: Status.ACTIVE,
  preferredName: "Sam",
} as unknown as User;

it("renders the mobile navigation without logging a React warning", () => {
  setViewportWidth(MOBILE_WIDTH);

  /*
   * Not mocked away - the calls are collected so a failure can print what was
   * actually logged, and an unexpected warning is as interesting as the one
   * being guarded.
   */
  const consoleError = jest.spyOn(console, "error").mockImplementation();

  try {
    render(
      <UserContext.Provider value={VIEWER}>
        <Header
          data={{
            sidebarValue: "explore",
            setSidebar: () => undefined,
            disabled: false,
          }}
          onViewGroupRoute={() => undefined}
        />
      </UserContext.Provider>,
      {
        // `Header` builds its unread-count query through `useTRPC()`, which
        // throws outside a provider, as it would in the app.
        wrapper: ({ children }) => (
          <QueryClientProvider client={new QueryClient()}>
            {children}
          </QueryClientProvider>
        ),
      },
    );

    // The bar really did render, so the assertion below is about a tree that
    // contains the four `MobileNavItem`s rather than an early return.
    expect(screen.getByTestId("navigation")).toBeInTheDocument();

    /*
     * Formatted through `util.format`-style substitution, so the attribute
     * name arrives as a separate argument rather than inside the template.
     * Stringifying the whole call is what makes the match independent of
     * which argument React puts it in.
     */
    const logged = consoleError.mock.calls.map((call) => JSON.stringify(call));

    expect(
      logged.filter((call) => call.includes("non-boolean attribute")),
    ).toEqual([]);

    // Nothing else either. `Header` is the app's most-rendered component and a
    // clean console here is worth more than a clean one for this attribute.
    expect(logged).toEqual([]);
  } finally {
    consoleError.mockRestore();
  }
});
