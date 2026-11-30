import { toast } from "react-toastify/unstyled";

/**
 * What the Header's Community entry says while `NEXT_PUBLIC_COMMUNITY_ENABLED`
 * is off (SCRUM-762).
 *
 * The entry is shown with the flag off on purpose, so people learn that
 * Community is coming before it opens. Clicking it shows this toast and does
 * not navigate: `/community` is a 404 until the flag is on, and sending
 * someone to a 404 from the app's own navigation would look like a bug.
 */
export const COMMUNITY_COMING_SOON_MESSAGE =
  "Community is coming soon. Check back later!";

/**
 * A fixed id, so pressing the entry again while the toast is still up does not
 * stack a second copy under it. react-toastify ignores a toast whose id is
 * already on screen.
 */
export const COMMUNITY_COMING_SOON_TOAST_ID = "community-coming-soon";

export const showCommunityComingSoon = (): void => {
  toast.info(COMMUNITY_COMING_SOON_MESSAGE, {
    toastId: COMMUNITY_COMING_SOON_TOAST_ID,
  });
};
