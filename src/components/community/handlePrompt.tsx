/**
 * The way to the handle gate from the feed (SCRUM-797) and from search
 * results (SCRUM-820), the two lists of `PostRow`s a first visit can land on.
 *
 * **Why the feed needs one.** Every student starts without a handle, so on a
 * first visit vote and save are disabled and Report is not drawn at all. The
 * only explanation was a `title` tooltip, which a touch screen never shows and
 * a disabled button cannot be focused to reveal. Nothing on the page led to the
 * gate, which lived on the composer and under a thread. So the controls read as
 * broken to exactly the people seeing them for the first time.
 *
 * **A banner, not re-enabled controls.** The other fix would have made every
 * vote, save and report control live for a non-member and routed each press to
 * the gate. That threads gate state through every row of every list, and it
 * still says nothing about Report, which a non-member never sees. One line
 * above the feed explains all three, and it is one tap from the gate.
 *
 * **The gate opens in place.** It is `HandleGate` itself, the same component
 * the composer and the thread use, so the disclosure text SCRUM-749 is
 * reviewing has one copy. Opening it here rather than linking to
 * `/community/new` means the student is back on the feed once they claim a
 * handle, with the controls already enabled, and never lands on a composer
 * they did not ask for.
 *
 * **Focus is kept, both ways.** Opening moves focus to the gate's heading,
 * which is the one thing in it that exists before its options have loaded
 * (SCRUM-867), and which a screen reader then reads as the step's name.
 * "Not now" puts it back on the button that opened the gate. A claim unmounts
 * the gate and everything around it, so focus moves to the confirmation, as
 * `ReportControl` does with its acknowledgement. Without that, a keyboard or
 * screen-reader user would be dropped on `<body>` and would hear nothing.
 *
 * Product UI — merges into NUCarpool.
 */
import { useEffect, useRef, useState } from "react";
import { HandleGate } from "./handleGate";

export const HandlePrompt = ({
  member,
  onClaimed,
}: {
  /**
   * `profiles.me` as the page read it. `undefined` while it loads or after it
   * failed, `null` for a student without a handle. Nothing is drawn for
   * `undefined`, so a member never sees the banner flash up while the
   * query is in flight.
   */
  member: { handle: string } | null | undefined;
  onClaimed: () => Promise<unknown> | void;
}) => {
  const [open, setOpen] = useState(false);
  const gate = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const confirmation = useRef<HTMLParagraphElement>(null);
  // Set only by "Not now". `open` is also false on the first render, so
  // without this the effect below would pull focus onto the banner before
  // anyone had used it.
  const returnFocus = useRef(false);

  // The gate only opens for a reader without a handle, so a handle arriving
  // while it is open is the claim made in it. Keying the confirmation on that
  // rather than on `onClaimed` matters for the order things happen in:
  // `HandleGate` refetches `profiles.me` *before* it calls back, so a flag set
  // in the callback would leave a render with neither the gate nor the
  // confirmation, and focus with nowhere to be. It also keeps the
  // confirmation off every other member's feed.
  const confirmed = open && member !== null && member !== undefined;

  useEffect(() => {
    if (open) gate.current?.querySelector<HTMLElement>("h2")?.focus();
  }, [open]);

  useEffect(() => {
    if (!open && returnFocus.current) {
      returnFocus.current = false;
      opener.current?.focus();
    }
  }, [open]);

  useEffect(() => {
    if (confirmed) confirmation.current?.focus();
  }, [confirmed]);

  if (confirmed) {
    return (
      <p
        ref={confirmation}
        role="status"
        tabIndex={-1}
        className="mt-4 rounded-lg border border-gray-200 px-4 py-3 text-sm text-gray-700 outline-none"
      >
        You&apos;re in as <span className="font-bold">{member.handle}</span>.
        You can now post, vote, save and report.
      </p>
    );
  }

  if (member !== null) return null;

  if (open) {
    return (
      <div ref={gate} className="mt-4">
        <HandleGate
          reason="post, vote, save and report"
          onClaimed={onClaimed}
        />
        <button
          type="button"
          onClick={() => {
            returnFocus.current = true;
            setOpen(false);
          }}
          className="focus-visible:outline-northeastern-red mt-2 rounded text-sm text-gray-600 hover:text-gray-900 focus-visible:outline-2 focus-visible:outline-offset-2"
        >
          Not now
        </button>
      </div>
    );
  }

  return (
    <div className="mt-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg border border-gray-200 px-4 py-3">
      <p className="text-sm text-gray-700">
        You can read everything here. To post, vote, save or report, you need a
        handle.
      </p>
      <button
        ref={opener}
        type="button"
        onClick={() => setOpen(true)}
        className="bg-northeastern-red font-montserrat focus-visible:outline-northeastern-red shrink-0 rounded-md px-4 py-2 text-sm font-bold text-white transition-colors hover:bg-[#a60d26] focus-visible:outline-2 focus-visible:outline-offset-2"
      >
        Choose a handle
      </button>
    </div>
  );
};
