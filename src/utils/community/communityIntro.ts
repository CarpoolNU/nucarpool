/**
 * Who is shown the one-step Community introduction on the map page
 * (SCRUM-862).
 *
 * The welcome tour runs once and is then complete for good, so its Community
 * step (SCRUM-861) never reaches anyone who finished the tour before that step
 * existed, nor tells anyone who saw its coming-soon wording that Community has
 * since opened. This introduction is for them, and only for them:
 *
 * - **The flag is on.** With it off there is nothing to introduce yet, and the
 *   Header's entry already says Community is coming soon.
 * - **The user is onboarded and has finished the tour.** A user who still owes
 *   the tour gets its Community step instead, and must not be shown both. The
 *   onboarding check mirrors the tour's own condition in `pages/index.tsx`.
 * - **No introduction is recorded yet.** `User.communityIntroSeenAt`, surfaced
 *   on the session as `communityIntroSeen`. Finishing the tour with the flag
 *   on records it too, which is what stops a new user being introduced twice.
 *
 * Pure and outside the component so the whole decision is a table test.
 */
export type CommunityIntroInputs = {
  communityEnabled: boolean;
  isOnboarded: boolean;
  tutorialCompleted: boolean;
  communityIntroSeen: boolean;
};

export const shouldShowCommunityIntro = ({
  communityEnabled,
  isOnboarded,
  tutorialCompleted,
  communityIntroSeen,
}: CommunityIntroInputs): boolean =>
  communityEnabled && isOnboarded && tutorialCompleted && !communityIntroSeen;
