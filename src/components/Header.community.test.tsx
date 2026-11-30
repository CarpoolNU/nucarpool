import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Role, Status } from "@prisma/client";
import Header, { HEADER_NAV_BUTTON_CLASS } from "./Header";
import { resetTrpcSpies } from "../testing/trpcHarness";
import { UserContext } from "../utils/userContext";
import { User } from "../utils/types";
import {
  DESKTOP_WIDTH,
  MOBILE_WIDTH,
  restoreViewportAfterEach,
  setViewportWidth,
} from "../testing/viewport";
import {
  resetRouterSpies,
  routerSpies,
  routerState,
} from "../testing/nextRouterStub";
import { resetToastSpies, toastSpies } from "../testing/toastStub";
import { COMMUNITY_COMING_SOON_MESSAGE } from "../utils/community/comingSoon";

/**
 * The Header's Community entry, with `NEXT_PUBLIC_COMMUNITY_ENABLED` off and
 * on (SCRUM-762).
 *
 * With the flag off the entry still renders, and pressing it shows a
 * coming-soon toast without navigating, because `/community` is a 404 until
 * the flag is on. With the flag on it navigates to `/community`. On a
 * Community page the Header marks Community as current and offers a way back
 * to the map.
 *
 * `nav/mobileNavPlan.test.ts` proves the mobile decision on its own. This file
 * proves the component is wired to it, at both viewports.
 *
 * `browserEnv` is replaced with a copy whose flag is a getter over state held
 * inside the mock factory, so each test chooses the flag through
 * `setCommunityEnabled`. Every other field keeps its real value, because the
 * Header's children read them.
 *
 * **The getter is installed with `Object.defineProperty`, not written into an
 * object literal after a spread.** The test build compiles
 * `{ ...real, get flag() {} }` to `Object.assign`, which reads the getter once
 * while the mock is built and stores the plain value it returned. Every test
 * would then see that first value whatever it set.
 */
jest.mock("../utils/env/browser", () => {
  const actual = jest.requireActual("../utils/env/browser");
  let enabled = false;
  const browserEnv = { ...actual.browserEnv };
  Object.defineProperty(browserEnv, "NEXT_PUBLIC_COMMUNITY_ENABLED", {
    get: () => enabled,
  });
  return {
    ...actual,
    browserEnv,
    __setCommunityEnabled: (value: boolean) => {
      enabled = value;
    },
  };
});

const setCommunityEnabled = (value: boolean) =>
  (
    jest.requireMock("../utils/env/browser") as {
      __setCommunityEnabled: (value: boolean) => void;
    }
  ).__setCommunityEnabled(value);

jest.mock("react-toastify/unstyled", () =>
  require("../testing/toastStub").buildToastMock(),
);

/**
 * `query` must be present: `Header` destructures `tab` out of it during
 * render. `pathname` is changed per test through `routerState()`.
 */
jest.mock("next/router", () =>
  require("../testing/nextRouterStub").buildRouterMock({
    pathname: "/",
    query: {},
  }),
);

/** The same stand-ins `Header.test.tsx` uses, for the same reasons. */
jest.mock("../utils/trpc", () =>
  require("../testing/trpcHarness").buildTrpcMock(
    {
      "user.messages.getUnreadMessageCount": { inertQuery: true },
      "user.getPresignedDownloadUrl": { query: async () => ({ url: null }) },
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

const mockPush = routerSpies().push;

beforeEach(() => {
  setCommunityEnabled(false);
  routerState().pathname = "/";
  resetTrpcSpies();
  resetRouterSpies();
  resetToastSpies();
});

const RIDER = {
  id: "rider-1",
  role: Role.RIDER,
  status: Status.ACTIVE,
  permission: "USER",
  preferredName: "Sam",
} as unknown as User;

const withProviders = (ui: React.ReactElement, user: User = RIDER) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <UserContext.Provider value={user}>{ui}</UserContext.Provider>
    </QueryClientProvider>,
  );

/** The map page's header, the way `pages/index.tsx` renders it. */
const renderMapHeader = ({ disabled = false } = {}) =>
  withProviders(
    <Header
      data={{
        sidebarValue: "explore",
        setSidebar: () => undefined,
        disabled,
      }}
      onViewGroupRoute={() => undefined}
    />,
  );

const desktopCommunity = () =>
  screen.getByRole("button", { name: "Community" });
const mobileCommunity = () => screen.getByTestId("community-sidebar");

/**
 * Clicks inside `act` and waits for it, because the desktop handler lowers its
 * spinner after the push settles. A bare `fireEvent` would leave that state
 * update outside `act`.
 */
const click = async (element: HTMLElement) => {
  await act(async () => {
    fireEvent.click(element);
  });
};

describe("with the Community flag off", () => {
  describe("on desktop", () => {
    beforeEach(() => {
      setViewportWidth(DESKTOP_WIDTH);
    });

    it("renders the Community entry on the map header", () => {
      renderMapHeader();

      expect(desktopCommunity()).toBeInTheDocument();
    });

    /**
     * On the map header Community belongs to the tab group, last, and wears
     * the tabs' own class. That is what spaces it from Admin, or from My Group
     * for a `USER`, by the same distance the tabs are from each other. Outside
     * the group it sat further off than any two tabs did. SCRUM-768.
     *
     * jsdom does no layout, so the distance itself is measured in Chromium in
     * the PR. This pins the structure that produces it. The class is compared
     * against the exported constant rather than spelled out, because a
     * utility named in a tracked file ships as CSS.
     */
    it.each([
      ["USER", ["Explore", "Requests", "My Group", "Community"]],
      ["ADMIN", ["Explore", "Requests", "My Group", "Admin", "Community"]],
    ])(
      "puts Community last in the map header's tab group for a %s",
      (permission, labels) => {
        withProviders(
          <Header
            data={{
              sidebarValue: "explore",
              setSidebar: () => undefined,
              disabled: false,
            }}
            onViewGroupRoute={() => undefined}
          />,
          { ...RIDER, permission } as unknown as User,
        );

        const group = screen.getByTestId("navigation-desktop");
        const buttons = Array.from(group.querySelectorAll("button"));
        expect(buttons.map((button) => button.textContent)).toEqual(labels);
        expect(buttons.at(-1)).toBe(desktopCommunity());
        expect(desktopCommunity().className.trim()).toBe(
          HEADER_NAV_BUTTON_CLASS,
        );
        // Rendered once: inside the group, and not again after it.
        expect(
          screen.getAllByRole("button", { name: "Community" }),
        ).toHaveLength(1);
      },
    );

    it("renders it on the profile and admin headers too", () => {
      const { unmount } = withProviders(<Header profile />);
      expect(desktopCommunity()).toBeInTheDocument();
      unmount();

      withProviders(<Header admin />);
      expect(desktopCommunity()).toBeInTheDocument();
    });

    it("shows the coming-soon toast and does not navigate", async () => {
      renderMapHeader();

      await click(desktopCommunity());

      expect(toastSpies().info).toHaveBeenCalledTimes(1);
      expect(toastSpies().info).toHaveBeenCalledWith(
        COMMUNITY_COMING_SOON_MESSAGE,
        expect.objectContaining({ toastId: expect.any(String) }),
      );
      expect(mockPush).not.toHaveBeenCalled();
    });

    it("renders no Community entry on the sign-in header", () => {
      // Nobody on that page is signed in, so there is no Community for them
      // to be told about yet.
      withProviders(<Header signIn />);

      expect(
        screen.queryByRole("button", { name: "Community" }),
      ).not.toBeInTheDocument();
      // The positive control, so the assertion above is not vacuous because
      // the header failed to render at all.
      expect(screen.getByText("CarpoolNU")).toBeInTheDocument();
    });
  });

  describe("on mobile", () => {
    beforeEach(() => {
      setViewportWidth(MOBILE_WIDTH);
    });

    it("renders the Community item in the bottom bar", () => {
      renderMapHeader();

      expect(mobileCommunity()).toBeInTheDocument();
      expect(mobileCommunity()).toHaveTextContent("Community");
    });

    it("shows the coming-soon toast and does not navigate", async () => {
      renderMapHeader();

      await click(mobileCommunity());

      expect(toastSpies().info).toHaveBeenCalledWith(
        COMMUNITY_COMING_SOON_MESSAGE,
        expect.anything(),
      );
      expect(mockPush).not.toHaveBeenCalled();
    });

    it("leaves the current tab highlighted", async () => {
      // Nothing was navigated to, so nothing else may light up.
      renderMapHeader();

      await click(mobileCommunity());

      expect(screen.getByTestId("explore-sidebar")).toHaveAttribute(
        "aria-current",
        "page",
      );
      expect(mobileCommunity()).not.toHaveAttribute("aria-current");
    });

    it("does not ask the profile page's guard, because nothing is left", async () => {
      routerState().pathname = "/profile";
      const checkChanges = jest.fn();
      withProviders(<Header profile checkChanges={checkChanges} />);

      await click(mobileCommunity());

      expect(checkChanges).not.toHaveBeenCalled();
      expect(toastSpies().info).toHaveBeenCalledTimes(1);
    });
  });
});

describe("with the Community flag on", () => {
  beforeEach(() => {
    setCommunityEnabled(true);
  });

  describe("on desktop", () => {
    beforeEach(() => {
      setViewportWidth(DESKTOP_WIDTH);
    });

    it("navigates to /community and shows no toast", async () => {
      renderMapHeader();

      await click(desktopCommunity());

      expect(mockPush).toHaveBeenCalledWith("/community");
      expect(toastSpies().info).not.toHaveBeenCalled();
    });

    it("stays live while the inactive blocker disables the map tabs", () => {
      // The blocker is about the map. Community is a page of its own, like
      // the profile, so it stays reachable.
      renderMapHeader({ disabled: true });

      expect(screen.getByRole("button", { name: "Explore" })).toBeDisabled();
      expect(desktopCommunity()).toBeEnabled();
    });
  });

  describe("on mobile", () => {
    beforeEach(() => {
      setViewportWidth(MOBILE_WIDTH);
    });

    it("navigates to /community from the map", async () => {
      renderMapHeader();

      await click(mobileCommunity());

      expect(mockPush).toHaveBeenCalledWith("/community");
      expect(toastSpies().info).not.toHaveBeenCalled();
    });

    it("asks the profile page's unsaved-changes guard before leaving", async () => {
      routerState().pathname = "/profile";
      const checkChanges = jest.fn();
      withProviders(<Header profile checkChanges={checkChanges} />);

      await click(mobileCommunity());

      // The guard is handed the navigation and decides when to run it, so
      // nothing has navigated yet.
      expect(checkChanges).toHaveBeenCalledTimes(1);
      expect(checkChanges).toHaveBeenCalledWith(expect.any(Function));
      expect(mockPush).not.toHaveBeenCalled();
    });

    it("stays live while the inactive blocker is up", () => {
      renderMapHeader({ disabled: true });

      expect(screen.getByTestId("explore-sidebar")).toBeDisabled();
      expect(mobileCommunity()).toBeEnabled();
    });
  });
});

describe("on a Community page", () => {
  beforeEach(() => {
    setCommunityEnabled(true);
    routerState().pathname = "/community/[postId]";
  });

  it("offers a Map button back on desktop", async () => {
    setViewportWidth(DESKTOP_WIDTH);
    withProviders(<Header community />);

    await click(screen.getByRole("button", { name: "Map" }));

    expect(mockPush).toHaveBeenCalledWith("/");
  });

  it("marks Community as the current page on desktop", () => {
    setViewportWidth(DESKTOP_WIDTH);
    withProviders(<Header community />);

    expect(desktopCommunity()).toHaveAttribute("aria-current", "page");
  });

  it("lights Community in the bottom bar and leaves Explore as the way back", async () => {
    setViewportWidth(MOBILE_WIDTH);
    withProviders(<Header community />);

    expect(mobileCommunity()).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId("explore-sidebar")).not.toHaveAttribute(
      "aria-current",
    );

    await click(screen.getByTestId("explore-sidebar"));

    expect(mockPush).toHaveBeenCalledWith({
      pathname: "/",
      query: { tab: "explore" },
    });
  });
});
