import "../styles/globals.css";
import type { AppProps } from "next/app";
import { Session } from "next-auth";
/**
 * `react-toastify/unstyled`, not `react-toastify`. Identical API; the only
 * difference is that it does not inject its stylesheet into a `<style>` element
 * at mount, which is what kept react-toastify on the list of libraries forcing
 * `'unsafe-inline'` in the CSP's `style-src`.
 *
 * **Every import of this library must use the same entry point.** The two are
 * separate modules with separate state — `toast` from one does not reach a
 * `ToastContainer` from the other, and the symptom is toasts silently never
 * appearing, with nothing failing. An ESLint rule in `.eslintrc.json` bans the
 * bare specifier so that mistake is a lint error rather than a bug report.
 */
import { ToastContainer } from "react-toastify/unstyled";
/**
 * Load-bearing, and now the *only* source of toast styling: `/unstyled` ships
 * no CSS and injects none. Deleting this import leaves every toast unstyled.
 */
import "react-toastify/dist/ReactToastify.css";
import { SessionProvider } from "next-auth/react";
import Head from "next/head";
import { TrpcProviders } from "../components/TrpcProviders";
import { ComplianceGate } from "../components/ComplianceGate";
import { MixpanelIdentity } from "../components/MixpanelIdentity";
import PageTitle from "../components/PageTitle";

export function MyApp({
  Component,
  pageProps: { session, ...pageProps },
}: AppProps<{ session: Session }>) {
  return (
    // Outermost, where `withTRPC` used to sit: it wrapped this whole component,
    // so everything below keeps the same tRPC and React Query context.
    <TrpcProviders>
      <Head>
        {/* The app's one viewport declaration, and the only place it should be
            set. A per-page copy leaves every other page on the bare
            `width=device-width` that Next's `defaultHead()` supplies - no page
            is unviewported, but no single place owns the tag either, and
            `viewport-fit` has to be set somewhere that covers all of them.

            `viewport-fit=cover` is what makes `env(safe-area-inset-*)` resolve
            to anything but zero. Without it the insets the mobile navigation
            reserves read as `0px` on the devices that have a home indicator,
            which is exactly where they matter.

            No `user-scalable=no` and no `maximum-scale`: either disables
            pinch-zoom, which is an accessibility defect. */}
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, viewport-fit=cover"
        />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" />
      </Head>
      {/* The backstop, so a page added without a title of its own is labelled
          "CarpoolNU" rather than its URL. It renders before the page does, and
          Next keeps the last `<title>` it is given, so a page's own wins. */}
      <PageTitle />
      <SessionProvider session={session} refetchOnWindowFocus={false}>
        <Component {...pageProps} />
        {/* Renders nothing; mounted here because analytics identity belongs to
            the session rather than to any one page. Without it every event the
            app emits is anonymous, so the referrer and UTM properties Mixpanel
            already collects cannot be joined to a signup. It has to sit inside
            `SessionProvider` to read the session at all. */}
        <MixpanelIdentity />
        {/* One gate for the whole app, so a signed-in user who has not accepted
            the terms is shown them on whichever page they land on. */}
        <ComplianceGate />
        {/* `closeOnClick` restates react-toastify v9's default, which v10
            dropped to `false`. The whole toast is the click target and every
            toast in the app dismissed that way before the upgrade, so losing it
            as a side effect of a version bump would be a silent regression.
            Turning it off is a UX decision, not a dependency one.

            `draggable` is deliberately *not* restored: v9 defaulted it to
            `true`, v11 to `"touch"`. Swipe-to-dismiss still works where it
            feels native, and dragging a toast with a mouse is a gesture
            upstream removed on purpose. */}
        <ToastContainer closeOnClick />
      </SessionProvider>
    </TrpcProviders>
  );
}

export default MyApp;
