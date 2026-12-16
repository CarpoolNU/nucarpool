import React, { useCallback, useEffect, useRef } from "react";
import { useSession } from "next-auth/react";
import { useMutation } from "@tanstack/react-query";
import { useTRPC } from "../utils/trpc";

import { driver, type Driver } from "driver.js";
import "driver.js/dist/driver.css";
import useIsMobile from "../utils/useIsMobile";
import {
  COMMUNITY_STEP_DESCRIPTION,
  COMMUNITY_STEP_TITLE,
} from "./WelcomeTutorial";

/**
 * Where the introduction points, per platform. The same two elements the
 * welcome tour's Community step anchors to (SCRUM-861): the Community button
 * in the desktop tab group, and the Community entry in the mobile bottom nav.
 * The bottom nav sits outside the explore sheet, so no sheet detent can cover
 * it and this component needs no detent handling.
 */
export const COMMUNITY_INTRO_ANCHORS = {
  desktop: '[data-testid="community-desktop"]',
  mobile: '[data-testid="community-sidebar"]',
} as const;

interface CommunityIntroProps {
  onComplete?: () => void;
}

/**
 * A one-step introduction to Community for users who finished the welcome
 * tour before it had a Community step, or while Community was still coming
 * soon (SCRUM-862). Who sees it is `shouldShowCommunityIntro`; this component
 * only shows it and records that it was seen.
 *
 * The copy is the tour's flag-on Community copy, imported rather than
 * repeated, so the two introductions cannot drift apart. Only the flag-on
 * wording is used: the caller never mounts this on a flag-off build.
 *
 * **Every dismissal counts as seen.** Done, ✕ and Escape all record it, and
 * none of them asks for confirmation, because there is nothing left to skip.
 * React tearing the popover down does not count. The lifecycle reasoning is
 * `WelcomeTutorial`'s, for the same driver.js behaviour, and the comments
 * there explain it in full.
 */
const CommunityIntro: React.FC<CommunityIntroProps> = ({ onComplete }) => {
  const { data: session, update } = useSession();
  const isMobile = useIsMobile();
  // Guards against a second recording from the same dismissal. A ref, for
  // the reasons `WelcomeTutorial` gives for its own `isCompletingRef`.
  const isRecordingRef = useRef(false);

  const trpc = useTRPC();

  const completeIntroMutation = useMutation(
    trpc.user.completeCommunityIntro.mutationOptions({
      onSuccess: async () => {
        // Refreshes `communityIntroSeen` on the session, which is what keeps
        // the map page from offering the introduction again.
        await update();
        onComplete?.();
      },
      onError: (error) => {
        // No toast: the popover is already gone, and telling the user
        // something went wrong with a dismissal would only confuse them. The
        // column is still null, so the introduction comes back on the next
        // visit, which is the retry.
        console.error("Error recording the Community introduction:", error);
        isRecordingRef.current = false;
      },
    }),
  );

  const handleDismiss = useCallback(async () => {
    if (isRecordingRef.current) return;
    isRecordingRef.current = true;
    try {
      await completeIntroMutation.mutateAsync();
    } catch {
      // Handled in `onError`.
    }
  }, [completeIntroMutation]);

  // Read through a ref so the tour effect does not depend on it. The
  // mutation object is rebuilt on every render, so depending on it would
  // rebuild the popover on every render (`WelcomeTutorial`, SCRUM-527).
  const handleDismissRef = useRef(handleDismiss);
  useEffect(() => {
    handleDismissRef.current = handleDismiss;
  }, [handleDismiss]);

  const hasUser = Boolean(session?.user);

  useEffect(() => {
    if (!hasUser) return;

    // Set by React's cleanup only, so an unmount or a StrictMode re-run is
    // never mistaken for the user dismissing the popover. driver.js's public
    // `destroy()` still fires `onDestroyed`.
    let isCleaningUp = false;

    const driverInstance: Driver = driver({
      popoverClass: "welcome-tutorial-popover",
      // "1 of 1" says nothing.
      showProgress: false,
      allowClose: true,
      overlayColor: "rgba(0, 0, 0, 0.4)",
      steps: [
        {
          element: isMobile
            ? COMMUNITY_INTRO_ANCHORS.mobile
            : COMMUNITY_INTRO_ANCHORS.desktop,
          popover: {
            title: COMMUNITY_STEP_TITLE,
            description: COMMUNITY_STEP_DESCRIPTION,
            side: isMobile ? "top" : "bottom",
            align: "center",
            // `next` is what renders the Done button on a last step, and
            // `nextBtnText` is left unset so driver.js labels it "Done".
            showButtons: ["next", "close"],
          },
        },
      ],
      onDestroyed: () => {
        if (isCleaningUp) return;
        handleDismissRef.current();
      },
      // Done, ✕, Escape and an overlay click all arrive here. Configured
      // explicitly, with no confirmation, so every one of them ends the
      // popover the same way.
      onDestroyStarted: () => {
        driverInstance.destroy();
      },
    });

    driverInstance.drive();

    return () => {
      isCleaningUp = true;
      driverInstance.destroy();
    };
  }, [hasUser, isMobile]);

  return null; // driver.js handles the UI
};

export default CommunityIntro;
