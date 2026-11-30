/**
 * What tapping an item in the mobile bottom navigation should do.
 *
 * Leaving the profile page must ask `checkChanges` — the unsaved-changes
 * guard the profile page hands to `Header` — before navigating away, the same
 * guard the desktop map button already consults, so `UnsavedModal` can appear
 * on mobile too.
 *
 * The decision is lifted out here for the same reason `viewRoutePlan.ts` was:
 * `Header` cannot be executed without a router, a tRPC client, a portal and a
 * `GroupPage`, so a rule living inside it is a rule nothing checks. This is
 * the established shape — a plan that decides, and a caller that
 * carries it out.
 *
 * **The hard navigation is kept deliberately.** A full page load, rather than
 * a client-side push, is load-bearing on real devices for leaving the profile
 * page for explore/requests. A full load does defeat any client-side guard —
 * but only if it happens first. Asking the page *before* navigating costs the
 * guard nothing, so no `beforeunload` fallback is needed.
 */

/**
 * The three map-page tabs the bottom navigation can reach. The profile and
 * Community are the other two items, and both are routes of their own.
 */
export type NavTab = "explore" | "requests" | "mygroup";

const NAV_TABS: readonly NavTab[] = ["explore", "requests", "mygroup"];

export const isNavTab = (option: string): option is NavTab =>
  (NAV_TABS as readonly string[]).includes(option);

/**
 * The href a full page load uses to leave the profile page.
 *
 * `?tab=` is read back by `Header`'s own `useEffect` on the destination page,
 * which is why the tab has to survive in the URL rather than in React state:
 * nothing survives a full load.
 */
export const tabHref = (tab: NavTab): string => `/?tab=${tab}`;

/**
 * A bottom-navigation item that is a route of its own rather than a sidebar
 * tab on the map page (SCRUM-762).
 *
 * Kept out of `NavTab` on purpose. Everything that accepts a `NavTab` means
 * "a view of the map page reached through `/?tab=`": `isNavTab`,
 * `isNavItemDisabled`, `Header`'s `?tab=` effect and `setSidebar`. Community is
 * none of those, so widening that union would make each of them accept a value
 * it cannot handle.
 */
export type NavRoute = "community";

/** Where the Community item goes once the flag is on. */
export const COMMUNITY_HREF = "/community";

/** Whether `pathname` is one of the Community pages. */
export const isCommunityPath = (pathname: string): boolean =>
  pathname === COMMUNITY_HREF || pathname.startsWith(`${COMMUNITY_HREF}/`);

export type MobileNavPlan =
  /** Ask the page's unsaved-changes guard first; it navigates when ready. */
  | { kind: "guard"; href: string; tab: NavTab | NavRoute }
  /** Leave the profile page with a full page load. */
  | { kind: "hardNavigate"; href: string; tab: NavTab | NavRoute }
  /** Client-side tab switch, staying on the map page. */
  | { kind: "switchTab"; tab: NavTab; reselected: boolean }
  /** Go to the profile page. */
  | { kind: "openProfile" }
  /** Client-side push to a route of its own, from anywhere but the profile page. */
  | { kind: "openRoute"; href: string }
  /**
   * Community while its flag is off: tell the user it is coming and stay
   * put. No navigation, so no guard either - nothing is being left.
   */
  | { kind: "comingSoon" }
  /** An option the bottom navigation does not handle. */
  | { kind: "ignore" };

/**
 * @param option the tapped item's id
 * @param pathname the current route, to tell whether the profile page is being
 *   left — the same `router.pathname` test the inline version used
 * @param hasUnsavedGuard whether a `checkChanges` prop was supplied. Only the
 *   profile page supplies one; the map and admin pages do not, and must keep
 *   navigating immediately.
 * @param currentTab the sidebar's current value, so a tap on the tab already
 *   showing can be told apart from one that switches in from elsewhere.
 *   `setSidebar(sameValue)` is a same-value `setState` and React bails out of
 *   it without firing the effects a real switch would - which is exactly the
 *   effect that resets the My Group sheet to its resting position. Without
 *   `reselected`, tapping My Group again while its sheet sits collapsed (from
 *   the header's Close button) would do nothing at all; only leaving for
 *   another tab and back would reopen it.
 * @param communityEnabled `NEXT_PUBLIC_COMMUNITY_ENABLED`, passed in rather
 *   than read here so this stays pure. While it is off the Community item is
 *   still shown but only announces itself: `/community` is a 404 until the
 *   flag is on, so navigating there would be a dead end.
 */
export function planMobileNav({
  option,
  pathname,
  hasUnsavedGuard,
  currentTab,
  communityEnabled,
}: {
  option: string;
  pathname: string;
  hasUnsavedGuard: boolean;
  currentTab?: string;
  communityEnabled: boolean;
}): MobileNavPlan {
  if (option === "profile") {
    return { kind: "openProfile" };
  }

  if (option === "community") {
    if (!communityEnabled) {
      return { kind: "comingSoon" };
    }

    if (!pathname.includes("/profile")) {
      return { kind: "openRoute", href: COMMUNITY_HREF };
    }

    // Leaving the profile page, so the same two plans the tabs get below: ask
    // the guard first when there is one, and leave with a full page load.
    return hasUnsavedGuard
      ? { kind: "guard", href: COMMUNITY_HREF, tab: "community" }
      : { kind: "hardNavigate", href: COMMUNITY_HREF, tab: "community" };
  }

  if (!isNavTab(option)) {
    return { kind: "ignore" };
  }

  // Not on the profile page, so there is nothing to lose and no full load
  // needed: the map page swaps its sidebar in place.
  if (!pathname.includes("/profile")) {
    return {
      kind: "switchTab",
      tab: option,
      reselected: option === currentTab,
    };
  }

  const href = tabHref(option);

  return hasUnsavedGuard
    ? { kind: "guard", href, tab: option }
    : { kind: "hardNavigate", href, tab: option };
}

/**
 * Which bottom-navigation item should be lit, or `null` when the current page
 * is not one of them.
 *
 * Split out here for the same reason `planMobileNav` is. `/admin` supplies no
 * `sidebarValue`, and there is no fourth tab for it and there should not be
 * one, so the honest answer is that none of the tabs is current — not a
 * fallback value that happens to look like one of them.
 *
 * `null` rather than a tab is therefore load-bearing: it is what lets the bar
 * render with nothing selected, which a value drawn only from `NavTab` could
 * not express.
 */
export type ActiveNavItem = NavTab | NavRoute | "profile" | null;

/**
 * @param pathname the current route. `includes` rather than equality, matching
 *   `planMobileNav` — `/profile/setup` is the profile page.
 * @param isAdmin the admin page's own `admin` prop. Taken from the caller
 *   rather than sniffed off `pathname` because the page states it directly,
 *   and a header told it is the admin header should agree with itself whatever
 *   route it is mounted on.
 * @param displayGroup whether the group modal is open, which the bar reflects
 *   even though it is not a route.
 * @param sidebarValue the map page's current sidebar, when it supplies one.
 * @param lastTapped the header's own fallback for pages that supply no
 *   `sidebarValue`.
 */
export function activeMobileNavItem({
  pathname,
  isAdmin,
  displayGroup,
  sidebarValue,
  lastTapped,
}: {
  pathname: string;
  isAdmin: boolean;
  displayGroup: boolean;
  sidebarValue?: string;
  lastTapped: string;
}): ActiveNavItem {
  if (pathname.includes("/profile")) {
    return "profile";
  }

  // A route, like the profile page, so the URL decides it rather than
  // whichever tab was tapped last.
  if (isCommunityPath(pathname)) {
    return "community";
  }

  // Before the group modal, so that opening it on the admin page - which has
  // no control that can - could not light a tab either.
  if (isAdmin) {
    return null;
  }

  if (displayGroup) {
    return "mygroup";
  }

  const candidate = sidebarValue || lastTapped;

  // Matches none of the tabs when `candidate` is not one, stated explicitly
  // so the return type can be the three tabs rather than `string`.
  return isNavTab(candidate) ? candidate : null;
}

/**
 * Whether a navigation control is inert because the header was handed
 * `disabled` - which `index.tsx` sets from `showsInactiveBlocker(user)`, so
 * in practice it means "the inactive blocker is on screen".
 *
 * **The rule, stated once for both viewports: the map tabs go dead, the route
 * to the profile stays live.** The blocker exists to send an inactive rider or
 * driver to the Account tab to reactivate, so the one control that gets them
 * there cannot be part of what the blocker switches off. Everything else in
 * the header moves between views of a map the blocker is already covering, and
 * has nothing to offer until the status changes.
 *
 * That is what the desktop header has always done, though not by consulting
 * this function: `renderSidebarOptions` gates its four tabs on `disabled`
 * while `DropDownMenu` - whose menu holds Profile - renders outside it and is
 * never gated. The mobile bar's Profile item stands in for that dropdown, so
 * honouring `disabled` on the three tabs and not on Profile makes the two
 * viewports agree rather than merely look similar.
 *
 * Pure, and beside `planMobileNav` for the same reason: `Header` cannot be
 * executed without a router, a tRPC client and a portal, so a rule living in
 * that component is a rule nothing checks.
 *
 * @param option the tapped item's id. `isNavTab` is what makes Profile exempt
 *   - the three tabs are exactly the ids it accepts, and "profile" is not one
 *   of them. An id that is neither is not disabled either, matching
 *   `planMobileNav`, which already answers `ignore` for it: there is no reason
 *   to grey out a control that was never going to act.
 * @param headerDisabled the header's own `data.disabled`. Optional because
 *   only `pages/index.tsx` supplies `data` at all; `/profile` and `/admin`
 *   render the same bar with no blocker to honour, and an absent value must
 *   leave every item live rather than read as disabled.
 */
export const isNavItemDisabled = ({
  option,
  headerDisabled,
}: {
  option: string;
  headerDisabled?: boolean;
}): boolean => headerDisabled === true && isNavTab(option);
