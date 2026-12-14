import React, {
  Dispatch,
  SetStateAction,
  useContext,
  useState,
  useEffect,
} from "react";
import styled from "styled-components";
import DropDownMenu from "./DropDownMenu";
import { createPortal } from "react-dom";
import { GroupPage } from "./Group/GroupPage";
import { useQuery } from "@tanstack/react-query";
import { useTRPC, realTimeQueryOptions } from "../utils/trpc";
import { UserContext } from "../utils/userContext";
import { useRouter } from "next/router";
import Spinner from "./Spinner";
import { unreadBadge } from "../utils/messages/unreadBadge";
import { useUnreadNotifications } from "../utils/messages/useUnreadNotifications";
import { PublicUser } from "../utils/types";
import useIsMobile from "../utils/useIsMobile";
// The same module `useIsMobile` and `tailwind.config.js` read, so the bar's own
// height, the space every caller reserves for it, and the width at which this
// file stops being mobile all have one definition. The module's docblock
// carries why the three queries below are `min-width` and not their inverse.
import {
  DESKTOP_MEDIA_QUERY,
  MOBILE_NAV_SPACE,
  MOBILE_NAV_LABEL_FONT_SIZE,
  HEADER_BAR_HEIGHT,
  HEADER_BAR_MIN_HEIGHT,
  HEADER_LOGO_MAX_FONT_SIZE,
} from "../utils/breakpoints";
import {
  activeMobileNavItem,
  COMMUNITY_HREF,
  isNavItemDisabled,
  planMobileNav,
  type NavTab,
} from "../utils/nav/mobileNavPlan";
import { type UnsavedChangesGuard } from "../utils/profile/signOutWithGuard";
import { browserEnv } from "../utils/env/browser";
import { showCommunityComingSoon } from "../utils/community/comingSoon";
import {
  HiOutlineMap,
  HiOutlineChatAlt2,
  HiOutlineUserGroup,
  HiOutlineNewspaper,
  HiOutlineUser,
} from "react-icons/hi";

/**
 * The header bar.
 *
 * **`height` and `min-height` are both required, not `height` alone.** The
 * bar is a percentage of the viewport, which on a short enough window falls
 * below the 44px Apple's HIG and WCAG 2.5.5 ask of a touch control. Every
 * control in this bar is a child of it, so `min-height` is the floor that
 * keeps the tabs and the profile trigger from being capped smaller than a
 * usable touch target.
 *
 * **Two declarations rather than `height: max(8.5%, 44px)`, and the two are
 * equivalent** - including on `/sign-in`, which renders this same bar inside an
 * auto-height flex column where the percentage has no definite containing
 * block. An unresolvable percentage inside a `max()` makes the whole math
 * function behave as `auto`, not as if the percentage had resolved to zero,
 * so that page's bar computes to `111px` under either spelling. `breakpoints.js`
 * has the measurement and the reasons this spelling was kept regardless, none
 * of which is that the other one breaks.
 *
 * `breakpoints.js` also carries the band this binds in - below 517.65px of
 * viewport height, so every desktop window renders the percentage unchanged -
 * and why the bar's children each need the same floor repeated rather than
 * inheriting this one.
 */
const HeaderDiv = styled.div`
  display: flex;
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  background-color: #c8102e;
  padding: 0 20px;
  box-shadow: 0px 4px 6px rgba(0, 0, 0, 0.25);
  height: ${HEADER_BAR_HEIGHT};
  min-height: ${HEADER_BAR_MIN_HEIGHT};
  width: 100%;
  z-index: 10;

  @media ${DESKTOP_MEDIA_QUERY} {
    padding: 0 40px;
  }
`;

/**
 * The mobile bottom navigation.
 *
 * `height` and `padding-bottom` are the load-bearing pair, and they are the
 * point of this block. The height comes from `MOBILE_NAV_SPACE`, which every
 * caller that reserves space for this bar also reads, so the value cannot
 * drift from what they expect.
 *
 * Both properties are needed, not either one. `MOBILE_NAV_SPACE` is
 * `60px + safe-area-inset-bottom`, and Tailwind's preflight makes this
 * `border-box`, so `padding-bottom` of the same inset leaves a content box for
 * the items while the bar itself still covers the home indicator. Setting the
 * height alone would push the icons *into* the indicator; setting the padding
 * alone would grow the bar past what callers subtract.
 *
 * **That content box is 59px, not 60** - this block's `border-top` is the
 * difference, and it had to be measured to find out.
 * `MobileNavItem` no longer assumes a figure for it at all; see that
 * component's comment.
 *
 * **`padding-left`/`padding-right` are the horizontal counterpart to the pair
 * above.** In portrait the horizontal insets are 0; the gap only shows in
 * landscape, where a notched or Dynamic Island iPhone reports a nonzero inset
 * on whichever side the sensor housing has rotated to. `width: 100%` means the
 * bar's own box - and therefore its background - still spans the full
 * viewport and covers the housing area; only the *items*, which live in the
 * padded content box, move clear of it. These are four explicit longhand
 * properties rather than one shorthand, because a shorthand here would reset
 * all four sides back to `0` and each side needs to read its own inset
 * independently.
 */
const MobileNav = styled.div`
  position: fixed;
  bottom: 0;
  left: 0;
  width: 100%;
  height: ${MOBILE_NAV_SPACE};
  display: flex;
  justify-content: space-around;
  align-items: center;
  background-color: #e6e6e6;
  padding-top: 0;
  padding-right: env(safe-area-inset-right, 0px);
  padding-bottom: env(safe-area-inset-bottom, 0px);
  padding-left: env(safe-area-inset-left, 0px);
  box-shadow: 0px -2px 6px rgba(0, 0, 0, 0.15);
  z-index: 100;
  border-top: 1px solid #d1d1d1;
`;

// A real <button>, not a div: this is the entire mobile navigation, and a div
// would not be reachable by keyboard. Tailwind's preflight already
// makes buttons inherit font and drop their border, but this is styled-
// components, so the resets are stated here.
//
// `$active`, not `active`: the `$` marks the prop *transient*, so
// styled-components v6 consumes it for the template below and does not forward
// it to the <button>. Without it React receives `active={true}` as a DOM
// attribute, declines to write it, and logs "Received `true` for a non-boolean
// attribute `active`". Worth knowing if you go looking for that
// warning: React caches it per attribute name at module scope, so it appears
// **once per page load** and never again - not once per element and not once
// per render, which is why `Header.console.test.tsx` has to be its own file.
//
// `height: 100%` plus `justify-content: center` is structural rather than
// arithmetic: it resolves against `MobileNav`'s content box, whatever that
// box measures, so the item's own border-box - and therefore its
// border-bottom, the only visual difference between the active and inactive
// states - is pinned to that edge by construction.
//
// The icon and label still want more room than the content box has once
// padding and the border are taken out (48px against roughly 39px), but
// flexbox lets that overflow bleed into the padding rather than past the box
// itself - so nothing here depends on the label wrapper's inherited
// line-height either.
//
// `width: 20%` is one fifth each: Explore, Requests, My Group, Community and
// Profile. It was 25% until SCRUM-762 added Community as the fifth item.
// A fifth is 64px at 320px wide, narrower than "Community" at 12px, so the
// label's font size is capped to fit below 345px: `MOBILE_NAV_LABEL_FONT_SIZE`
// carries the figures. That cap assumes five items, so adding a sixth means
// changing `MOBILE_NAV_ITEM_COUNT` as well as this width.
// `layoutFixtures.ts` copies this block for two measured fixtures, so a change
// here means measuring them again.
const MobileNavItem = styled.button<{ $active: boolean }>`
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  height: 100%;
  padding: 8px 0;
  width: 20%;
  background: none;
  border: none;
  color: inherit;
  font: inherit;
  border-bottom: ${(props) =>
    props.$active ? "4px solid #000" : "4px solid transparent"};
  cursor: pointer;

  /* An affordance for the disabled state, because without one the bar is four
     identical-looking icons of which three silently do nothing - the same
     incoherence SCRUM-669 was about, just moved. The cursor is reset because
     the rule above sets pointer unconditionally, and a dead control must not
     claim to be clickable.

     The desktop tabs now fade to the same 0.4, carried by the Tailwind class
     they all draw from - one figure for both viewports, so the two read as one
     decision rather than two guesses. They take no cursor reset, because
     nothing sets pointer on them: preflight leaves a button on the UA default,
     which is already the default cursor. SCRUM-673. */
  &:disabled {
    cursor: default;
    opacity: 0.4;
  }

  &:focus-visible {
    outline: 2px solid #c8102e;
    outline-offset: -2px;
  }
`;

/**
 * The in-page logo, which is the bar's only child on the pages that give the
 * bar a definite height.
 *
 * **`height: 100%`, not a pixel figure.**
 * `HeaderDiv` above is a percentage of the viewport, so a fixed pixel height
 * has no relationship to the parent's and overhangs whenever the parent is
 * smaller than it. `100%` cannot do that at any viewport, because it *is* the
 * bar.
 *
 * `line-height: normal` follows from the same constraint: a fixed line-height
 * would be a second independent number a short bar could not hold either.
 * `normal` makes the line box follow the font rather than contradict it.
 *
 * **The font size is capped and not replaced.** `min()` picks the design size
 * wherever it fits, so an ordinary desktop window renders the full 48px
 * design size - measured identical at 1440x900 - and only a bar too short to
 * hold that line scales it down. `HEADER_LOGO_MAX_FONT_SIZE` carries the
 * derivation and the measured `1.15` behind it.
 *
 * Both `min()` calls name their own design size rather than sharing one: 32px
 * and 48px are different decisions about two different widths, and the cap is
 * the only thing they have in common.
 */
export const Logo = styled.button`
  font-family: "Lato", sans-serif;
  height: 100%;
  font-style: normal;
  font-weight: 700;
  font-size: min(32px, ${HEADER_LOGO_MAX_FONT_SIZE});
  line-height: normal;
  display: flex;
  align-items: center;
  text-align: center;
  color: #f4f4f4;

  /* It routes to "/", so it is a control and not a heading - a styled h1
     with an onClick is reachable by pointer only. These undo what a button
     brings by default rather than add anything new: the background, border,
     padding and cursor a <button> carries that a heading does not need
     declared. The font and colour above already override the font: inherit
     that Tailwind's preflight puts on buttons, which is why they are
     unchanged. */
  appearance: none;
  background: none;
  border: none;
  padding: 0;
  cursor: pointer;

  /* Light, and inset. The bar behind this is #c8102e, so this repo's usual red
     ring would be invisible on it; and the logo is height: 100% of that bar,
     so a positive offset would draw outside it - the same reason
     MobileNavItem above insets its own. */
  &:focus-visible {
    outline: 2px solid #f4f4f4;
    outline-offset: -2px;
  }

  @media ${DESKTOP_MEDIA_QUERY} {
    font-size: min(48px, ${HEADER_LOGO_MAX_FONT_SIZE});
  }
`;

/**
 * The sign-in logo, and **deliberately not given `Logo`'s treatment above.**
 *
 * It looks like the same defect and is not, which is the reason this comment
 * exists rather than a matching edit. `sign-in.tsx:68` renders `Header` inside
 * a `w-fit` card in an auto-height flex column, so `HeaderDiv`'s `height: 8.5%`
 * has no definite containing block to resolve against and falls back to
 * `auto`: on that page the bar takes its height *from* this logo instead of
 * imposing one on it. Measured in Chromium at 667x375 against the compiled
 * stylesheet, the bar computes to `111px` and this logo's box ends exactly at
 * the bar's own bottom edge - an overflow of 0.
 *
 * So the two changes that fix `Logo` would both be regressions here. `100%`
 * against an auto-height parent collapses to the line box and shrinks the
 * card's header by about half; the `dvh` font cap is derived from a bar that
 * is 8.5% of the viewport, which this one is not, so it would shrink the
 * sign-in logo on a short window where the card has room to spare.
 *
 * Leaving it untouched is also what keeps `/sign-in` out of the blast radius:
 * `Logo` and `SigninLogo` are used nowhere but this file, and only in the two
 * arms of one ternary, so the pages are genuinely separable.
 */
export const SigninLogo = styled.h1`
  font-family: "Lato", sans-serif;
  height: 70px;
  font-style: normal;
  font-weight: 700;
  font-size: 32px;
  line-height: normal;
  display: flex;
  align-items: center;
  text-align: center;
  color: #f4f4f4;
  justify-content: center;
  width: 100%;

  @media ${DESKTOP_MEDIA_QUERY} {
    font-size: 48px;
    height: 111px;
    line-height: 77px;
  }
`;

/**
 * One desktop navigation tab's classes.
 *
 * `py-header-nav-y` caps the vertical padding against the bar's own height,
 * so a tab is 60px wherever 60px fits and exactly the bar's height everywhere
 * else. `px-4` is the horizontal padding, at 16px. `breakpoints.js` carries
 * the derivation and the measured 28px line box it turns on.
 *
 * Hoisted into a constant because the six branches below return two distinct
 * strings between them, so the padding would otherwise live in the file six
 * times.
 *
 * The disabled variant is the only state-dependent utility here, and it is
 * carried by the class rather than chosen by `renderClassName`: the styling
 * then follows the native attribute the four buttons already set, so the two
 * cannot drift apart and the function never learns about the state. It fades
 * the whole tab, which is what keeps the active one's underline honest - the
 * underline marks where the user is, not what they can press, so dimming it
 * with the rest says "inert" without losing the position. The Requests badge
 * is a child and fades with it, for the same reason. The figure is the 0.4
 * `MobileNavItem` uses, deliberately. SCRUM-673.
 */
export const HEADER_NAV_BUTTON_CLASS =
  "rounded-xl px-4 py-header-nav-y font-medium text-xl text-white disabled:opacity-40";

/** The same tab, underlined, which is how the active one is marked. */
export const HEADER_NAV_BUTTON_ACTIVE_CLASS = `underline underline-offset-8 ${HEADER_NAV_BUTTON_CLASS}`;

interface HeaderProps {
  data?: {
    sidebarValue: string;
    setSidebar: Dispatch<SetStateAction<HeaderOptions>>;
    /**
     * Switches off the header's map navigation. `pages/index.tsx` sets it from
     * `showsInactiveBlocker(user)` at both of its render sites, so it means
     * "the inactive blocker is on screen".
     *
     * **Read by both viewports, and they apply one rule**: the map tabs go
     * dead and the route to the profile stays live, because that route is how
     * the user clears the status the blocker is complaining about.
     * `isNavItemDisabled` states the rule and explains it; the desktop tabs
     * below and the mobile bar's three tabs both follow it, while
     * `DropDownMenu` and the mobile Profile item - the two ways to the profile
     * - are deliberately outside it.
     *
     * It used to be read only by `renderSidebarOptions`, which meant a phone
     * supplied a value nothing looked at and an inactive user could walk
     * between tabs behind the blocker. SCRUM-669.
     */
    disabled: boolean;
    /**
     * Called when the mobile bottom nav's My Group tab is tapped while it is
     * already the active tab. Without this hook that case does nothing:
     * `setSidebar` receives the same value it already held, React bails out
     * of the same-value `setState` without re-rendering, and the page's own
     * tab-change effect - the one that resets the sheet to its resting
     * position - never runs. This hook runs that reset directly, which is
     * what lets tapping My Group again reopen a sheet the header's Close
     * button collapsed. Optional because only `pages/index.tsx` has a sheet
     * detent to reset; nothing else supplying `data` needs it.
     */
    onMyGroupReselected?: () => void;
  };
  admin?: boolean;
  signIn?: boolean;
  profile?: boolean;
  /**
   * Set by `CommunityShell`, so the header on a Community page underlines
   * Community and offers a Map button back, the way the profile page's header
   * does. SCRUM-762.
   */
  community?: boolean;
  /**
   * The profile page's unsaved-changes guard. Given the navigation the header
   * wants to perform, it either runs it immediately or shows `UnsavedModal`
   * and runs it after the user decides.
   *
   * Taking the navigation as a callback rather than a destination string keeps
   * the full page load here, where the reason for it is documented, instead
   * of teaching the profile page when to bypass the router.
   *
   * The type lives in `signOutWithGuard` alongside its other consumers, so the
   * set of things that take the guard is one grep rather than inline
   * declarations that could drift apart.
   */
  checkChanges?: UnsavedChangesGuard;
  onViewGroupRoute?: (driver: PublicUser, riders: PublicUser[]) => void;
}

/**
 * The union lives beside `planMobileNav`, so the plan and the header cannot
 * disagree about what a tab is.
 */
export type HeaderOptions = NavTab;

const Header = (props: HeaderProps) => {
  const [isLoading, setIsLoading] = useState(false);
  const [activeNav, setActiveNav] = useState<string>("explore");
  // Refetched when the tab comes back, because this is the one query with no
  // other way to recover: `Header` never unmounts while the user stays on `/`,
  // so `refetchOnMount: false` never gets a second chance, and the count only
  // otherwise moves on a live `sendNotification`. A notification missed while
  // the phone was locked would leave the badge wrong for the rest of the
  // session. `useUnreadNotifications` covers the same gap from the transport
  // side, for a socket that drops without the tab ever being backgrounded.
  const trpc = useTRPC();
  const { data: unreadMessagesCount } = useQuery(
    trpc.user.messages.getUnreadMessageCount.queryOptions(
      undefined,
      realTimeQueryOptions,
    ),
  );
  const user = useContext(UserContext);
  const router = useRouter();

  const [displayGroup, setDisplayGroup] = useState<boolean>(false);

  /**
   * The badge, from the server count alone: `useUnreadNotifications`
   * invalidates the query whenever a Pusher notification arrives, so there is
   * one number and it is the true one.
   */
  const badge = unreadBadge(unreadMessagesCount);

  // One shared definition, rather than a private `<= 768` check plus an
  // optional prop that would let a caller disagree with it.
  const isMobile = useIsMobile();

  // The Pusher subscription that keeps the count above honest.
  useUnreadNotifications(user?.id);

  const renderClassName = (sidebarValue: string, sidebarText: string) => {
    if (sidebarValue == "explore" && sidebarText == "explore") {
      return HEADER_NAV_BUTTON_ACTIVE_CLASS;
    } else if (sidebarValue == "requests" && sidebarText == "explore") {
      return HEADER_NAV_BUTTON_CLASS;
    }

    if (sidebarValue == "requests" && sidebarText == "requests") {
      return HEADER_NAV_BUTTON_ACTIVE_CLASS;
    } else if (sidebarValue == "explore" && sidebarText == "requests") {
      return HEADER_NAV_BUTTON_CLASS;
    }

    if (displayGroup) {
      return HEADER_NAV_BUTTON_ACTIVE_CLASS;
    } else {
      return HEADER_NAV_BUTTON_CLASS;
    }
  };

  /**
   * Deliberately does **not** call `props.checkChanges`, although it leaves
   * the profile page - `useUnsavedChangesGuard` intercepts this at the router
   * instead. Adding a fifth hand-wired guard call here is what the hook exists
   * to stop: the next control added would need one too, and the cost of
   * forgetting is a user's edits.
   *
   * The `finally` is because of that interception. Aborting a route change
   * means throwing from a `routeChangeStart` listener, which rejects the
   * `push` below, and without it the rejection would skip `setIsLoading(false)`
   * and strand this header in its loading state. Invisible today - `isLoading`
   * is read only by `renderSidebarOptions`, which renders only when `data` is
   * supplied and the profile page supplies none - so this keeps a true
   * invariant true rather than fixing an observable bug.
   */
  const handleAdminClick = async () => {
    setIsLoading(true);
    try {
      await router.push(props.admin ? "/" : "/admin");
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * The desktop Community button.
   *
   * While the flag is off it only shows the coming-soon toast:
   * `/community` is a 404 until then, so there is nowhere to go yet.
   *
   * With the flag on it is a plain `router.push`, the same as
   * `handleAdminClick` above and for the same reason. On `/profile`,
   * `useUnsavedChangesGuard` intercepts the push at the router, so the
   * unsaved-changes modal still appears without a guard call here.
   */
  const handleCommunityClick = async () => {
    if (!browserEnv.NEXT_PUBLIC_COMMUNITY_ENABLED) {
      showCommunityComingSoon();
      return;
    }
    setIsLoading(true);
    try {
      await router.push(COMMUNITY_HREF);
    } finally {
      setIsLoading(false);
    }
  };

  const handleMapClick = async () => {
    if (props.checkChanges) {
      await props.checkChanges(async () => {
        setIsLoading(true);
        await router.push("/");
        setIsLoading(false);
      });
    } else {
      // explicit navigation
      setIsLoading(true);
      await router.push("/");
      setIsLoading(false);
    }
  };

  /**
   * The mobile bottom navigation.
   *
   * **Deliberately shows no loading interstitial.** `isLoading` is read only
   * by `renderSidebarOptions`, which is called below the
   * `isMobile && !props.signIn` early return - so on a phone every write to
   * it was written and never read. The writes were removed rather than given
   * a reader: the desktop spinner covers the viewport, and on a tab switch
   * that stays on the map that is a heavier interruption than the wait it
   * would be reporting. The `guard` case had a second reason of its own - the
   * modal is rendered by the profile page, and a full-screen spinner raised
   * first would cover it and stay up if the user cancels.
   *
   * If a phone ever does need progress feedback here, a busy state on the
   * tapped item is the proportionate shape, not this header's spinner.
   * SCRUM-712.
   */
  const handleMobileNavClick = (option: string) => {
    const plan = planMobileNav({
      option,
      pathname: router.pathname,
      hasUnsavedGuard: props.checkChanges !== undefined,
      currentTab: props.data?.sidebarValue,
      communityEnabled: browserEnv.NEXT_PUBLIC_COMMUNITY_ENABLED,
    });

    // Coming soon goes nowhere, so it must not move the highlight either.
    if (plan.kind === "comingSoon") {
      showCommunityComingSoon();
      return;
    }

    // Set before the guard runs, and harmless there: `renderMobileNav` pins
    // the highlight to "profile" whenever the route is the profile page, so a
    // cancelled modal cannot leave a tab lit that was never reached.
    setActiveNav(option);

    // The full page load the profile page needs, deliberately not run until
    // the guard below has had its say.
    const leaveProfile = (href: string) => {
      // Don't use timeout - let the browser handle the navigation naturally
      window.location.href = href;
    };

    switch (plan.kind) {
      case "guard":
        void props.checkChanges?.(() => leaveProfile(plan.href));
        return;

      case "hardNavigate":
        leaveProfile(plan.href);
        return;

      case "switchTab":
        router.push({ pathname: "/", query: { tab: plan.tab } }).finally(() => {
          if (props.data?.setSidebar) {
            props.data.setSidebar(plan.tab);
          }
          // `setSidebar` above is a same-value `setState` on a reselect, so it
          // does not itself reopen a collapsed My Group sheet - see
          // `onMyGroupReselected`'s docblock.
          if (plan.tab === "mygroup" && plan.reselected) {
            props.data?.onMyGroupReselected?.();
          }
        });
        return;

      case "openProfile":
        void router.push("/profile");
        return;

      case "openRoute":
        void router.push(plan.href);
        return;

      case "ignore":
        return;
    }
  };

  useEffect(() => {
    const { showGroup } = router.query;

    // Handle showGroup parameter (from profile -> My Group navigation)
    if (showGroup === "true") {
      setDisplayGroup(true);
      // Clean up URL parameter after showing modal
      const { showGroup: _, ...restQuery } = router.query;
      if (Object.keys(restQuery).length > 0) {
        router.replace({ pathname: "/", query: restQuery }, undefined, {
          shallow: true,
        });
      } else {
        router.replace("/", undefined, { shallow: true });
      }
    }
  }, [router.query, router]);

  /*
   * Handle the tab parameter (explore/requests/mygroup navigation) - once per
   * value the URL carries, not once per render.
   *
   * The desktop tab buttons only swap the sidebar and leave the URL alone, so
   * the `tab` param can stay set after a desktop navigation - which the
   * mobile nav's `/?tab=requests` leaves behind for a tablet rotated or a
   * window resized across `md`.
   *
   * Keyed on the tab string and the setter rather than on `props.data`:
   * `data.setSidebar` is a `useState` setter and stable; `tab` is a string, so
   * a re-render that carries the same value is not a change, unlike a
   * dependency on the whole `data` object literal would be.
   */
  const { tab } = router.query;
  const setSidebarFromUrl = props.data?.setSidebar;
  useEffect(() => {
    if (
      (tab === "explore" || tab === "requests" || tab === "mygroup") &&
      setSidebarFromUrl
    ) {
      setSidebarFromUrl(tab);
      setActiveNav(tab);
    }
  }, [tab, setSidebarFromUrl]);

  const renderSidebarOptions = ({
    sidebarValue,
    setSidebar,
    disabled,
  }: {
    sidebarValue: string;
    setSidebar: Dispatch<SetStateAction<HeaderOptions>>;
    disabled: boolean;
  }) => {
    if (isLoading) {
      return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-white">
          <Spinner />
        </div>
      );
    }

    /**
     * The desktop tab buttons. A sidebar swap, nothing more.
     *
     * `renderSidebarOptions` renders only when `props.data` is supplied, and
     * the sole caller that supplies it is `pages/index.tsx` at route `/`. So
     * `props.profile` is always undefined here and `router.pathname` is
     * always `/`.
     *
     * **If a page ever passes both `data` and `profile`, this needs the
     * guard** - leaving the profile page without consulting `checkChanges`
     * would be a real defect. Route it through `planMobileNav`'s equivalent
     * rather than a hard navigation.
     *
     * This is a plain forward to `setSidebar`. Kept as a named function
     * rather than inlined because it is the one place a future guard would be
     * added, which is what the warning above is about.
     */
    const handleSidebarChange = (option: HeaderOptions) => {
      setSidebar(option);
    };

    return (
      <div className="pr-8" data-testid="navigation-desktop">
        <button
          onClick={() => {
            handleSidebarChange("explore");
          }}
          disabled={disabled}
          className={renderClassName(sidebarValue, "explore")}
        >
          Explore
        </button>
        <button
          onClick={() => {
            handleSidebarChange("requests");
          }}
          disabled={disabled}
          className={`${renderClassName(sidebarValue, "requests")} relative`}
        >
          Requests
          {badge.show && (
            <span className="absolute top-0 right-0 flex h-6 w-6 items-center justify-center rounded-full bg-white">
              <span className="text-northeastern-red text-xs font-bold">
                {badge.count}
              </span>
            </span>
          )}
        </button>
        <button
          onClick={() => setDisplayGroup(true)}
          disabled={disabled}
          className={renderClassName(sidebarValue, "filler")}
        >
          My Group
        </button>
        {user?.permission !== "USER" && (
          <button
            onClick={handleAdminClick}
            disabled={disabled}
            className={renderClassName(sidebarValue, "filler")}
          >
            Admin
          </button>
        )}
        {/* Inside the tab group so it gets the tabs' spacing. See
            `renderCommunityButton`. Not given `disabled`. */}
        {renderCommunityButton({ inTabGroup: true })}
      </div>
    );
  };

  const renderMobileNav = () => {
    // Decided beside `planMobileNav` rather than here, because `Header` cannot
    // be executed without a router, a tRPC client and a portal - so a rule
    // living in this function is a rule nothing checks.
    const currentActiveTab = activeMobileNavItem({
      pathname: router.pathname,
      isAdmin: props.admin ?? false,
      displayGroup,
      sidebarValue: props.data?.sidebarValue,
      lastTapped: activeNav,
    });

    const navItems = [
      {
        id: "explore",
        icon: <HiOutlineMap />,
        label: "Explore",
        testId: "explore-sidebar",
      },
      {
        id: "requests",
        icon: <HiOutlineChatAlt2 />,
        label: "Requests",
        badge: badge.show,
        testId: "requests-sidebar",
      },
      {
        id: "mygroup",
        icon: <HiOutlineUserGroup />,
        label: "My Group",
        testId: "mygroup-sidebar",
      },
      {
        id: "community",
        icon: <HiOutlineNewspaper />,
        label: "Community",
        testId: "community-sidebar",
      },
      {
        id: "profile",
        icon: <HiOutlineUser />,
        label: "Profile",
        testId: "profile-sidebar",
      },
    ];

    return (
      <MobileNav data-testid="navigation">
        {navItems.map((item) => (
          <MobileNavItem
            key={item.id}
            type="button"
            $active={currentActiveTab === item.id}
            aria-current={currentActiveTab === item.id ? "page" : undefined}
            // The native attribute, which is what the desktop tabs use, so
            // both viewports stop the click the same way rather than one of
            // them relying on the handler declining to act.
            disabled={isNavItemDisabled({
              option: item.id,
              headerDisabled: props.data?.disabled,
            })}
            onClick={() => {
              handleMobileNavClick(item.id);
            }}
            data-testid={item.testId}
          >
            {/* Spans, not divs: a <button> may not contain flow content. They
                are flex items here, so they lay out exactly as before. */}
            <span
              style={{ fontSize: "24px", display: "flex" }}
              aria-hidden="true"
            >
              {item.icon}
            </span>
            <span style={{ position: "relative", display: "block" }}>
              {item.badge && (
                <span
                  style={{
                    position: "absolute",
                    top: "-18px",
                    right: "-10px",
                    background: "#c8102e",
                    color: "white",
                    borderRadius: "50%",
                    width: "20px",
                    height: "20px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontSize: "12px",
                  }}
                >
                  {badge.count}
                </span>
              )}
              {/* 12px wherever the widest label fits a fifth of the bar, and
                  smaller only below 345px wide. SCRUM-764. */}
              <span
                style={{
                  fontSize: MOBILE_NAV_LABEL_FONT_SIZE,
                  fontWeight: "500",
                }}
              >
                {item.label}
              </span>
            </span>
          </MobileNavItem>
        ))}
      </MobileNav>
    );
  };

  /**
   * The desktop Community button, rendered on every signed-in desktop header
   * (the map, profile, admin and Community pages).
   *
   * **The inactive blocker never disables it.** That is the rule
   * `isNavItemDisabled` states for the mobile bar: only the map tabs go dead,
   * because only they are views of the map the blocker covers. Community is a
   * page of its own, the same as the profile. So it takes no `disabled` prop,
   * even on the map page, where it sits among the tabs that do.
   *
   * **Its spacing follows whichever row it is in.** On the map page
   * `renderSidebarOptions` renders it with `inTabGroup`, inside the tab group
   * and with the tabs' own class. That puts it the same distance from Admin, or
   * from My Group for a `USER`, as each tab is from the next. Outside the group
   * the tabs' 16px padding and the group's 32px trailing padding added up to a
   * wider gap before Community than between any two tabs. SCRUM-768.
   *
   * Everywhere else it takes the same right padding as the Map, Admin and Home
   * buttons beside it, so those rows stay evenly spaced too. It is underlined
   * on Community's own pages, the same way the active map tab is marked.
   */
  const renderCommunityButton = ({
    inTabGroup = false,
  }: { inTabGroup?: boolean } = {}) => {
    if (props.signIn) return null;
    const underline = props.community ? "underline underline-offset-8" : "";
    return (
      <button
        type="button"
        onClick={handleCommunityClick}
        aria-current={props.community ? "page" : undefined}
        data-testid="community-desktop"
        className={
          inTabGroup
            ? `${HEADER_NAV_BUTTON_CLASS} ${underline}`
            : `rounded-xl pr-10 text-xl font-medium text-white ${underline}`
        }
      >
        Community
      </button>
    );
  };

  if (isMobile && !props.signIn) {
    return (
      <>
        {renderMobileNav()}
        {displayGroup &&
          createPortal(
            <GroupPage
              onClose={() => setDisplayGroup(false)}
              onViewGroupRoute={props.onViewGroupRoute!}
            />,
            document.body,
          )}
      </>
    );
  }

  return (
    <>
      <HeaderDiv>
        {props.signIn ? (
          <SigninLogo>CarpoolNU</SigninLogo>
        ) : (
          <Logo type="button" onClick={() => router.push("/")}>
            CarpoolNU
          </Logo>
        )}
        {props.admin ? (
          <div className="flex items-center">
            <button
              onClick={handleAdminClick}
              className="rounded-xl pr-10 text-xl font-medium text-white"
            >
              Home
            </button>
            {renderCommunityButton()}
            {!props.signIn && (
              <DropDownMenu checkChanges={props.checkChanges} />
            )}
          </div>
        ) : (
          <div className="flex items-center">
            {props.data && renderSidebarOptions(props.data)}
            {props.profile && (
              <div className="flex">
                <button
                  onClick={handleMapClick}
                  className="rounded-xl pr-10 text-xl font-medium text-white"
                >
                  Map
                </button>
                {user?.permission !== "USER" && (
                  <button
                    onClick={handleAdminClick}
                    className="rounded-xl pr-10 text-xl font-medium text-white"
                  >
                    Admin
                  </button>
                )}
              </div>
            )}
            {/* The way back to the map from Community, the same button the
                profile page has. No guard to consult: the post composer keeps
                its draft in `sessionStorage`, so leaving it loses nothing
                (SCRUM-811, `postDraft.ts`). A reply or an edit open on a
                thread is still plain component state, and is lost. */}
            {props.community && (
              <button
                type="button"
                onClick={handleMapClick}
                className="rounded-xl pr-10 text-xl font-medium text-white"
              >
                Map
              </button>
            )}
            {/* The map page renders it inside its tab group instead. */}
            {!props.data && renderCommunityButton()}
            {/* The guard reaches the dropdown's Sign Out the same way it
                reaches the Map button above: `undefined` everywhere except
                `/profile`, the only page that asks before discarding edits.
                Community's post composer keeps its draft instead. */}
            {!props.signIn && (
              <DropDownMenu checkChanges={props.checkChanges} />
            )}
          </div>
        )}
      </HeaderDiv>

      {displayGroup &&
        createPortal(
          <GroupPage
            onClose={() => setDisplayGroup(false)}
            onViewGroupRoute={props.onViewGroupRoute!}
          />,
          document.body,
        )}
    </>
  );
};

export default Header;
