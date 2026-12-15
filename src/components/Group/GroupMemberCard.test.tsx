/**
 * The two-step confirmation in front of Delete Group, Leave Group and Remove.
 *
 * `GroupMemberCard` is rendered directly rather than through `GroupPage`, and
 * that is the point rather than a shortcut: the card takes `actionLabel` and
 * `onAction` as props, so a `jest.fn()` here observes the handler the real
 * call sites wire to `handleDeleteGroup` and `handleRemoveRider` without a
 * trpc client, a group fixture or a mutation mock in between.
 * `GroupPage.test.tsx` renders a user with no `carpoolId` at all and therefore
 * draws no member rows; `GroupPage.driverless.test.tsx` owns the question of
 * *which* actions each group state offers. This file owns what happens once
 * one of them is pressed.
 *
 * **What these assertions are and are not.** This pins a geometry defect:
 * Confirm and Cancel were 36px tall, 8px apart, and Confirm sat in territory
 * the trigger had just occupied. jsdom does no layout and resolves no
 * Tailwind - `getBoundingClientRect()` is all zeros here, see
 * `testing/viewport.ts` - so height, spacing and "which button is under that
 * point" are **not assertable in this file**. The 44px, the 24px and the
 * absence of overlap were measured in Chromium at 375px against the project's
 * compiled stylesheet, and the numbers are recorded in the component's own
 * comment.
 *
 * The same defect recurs on the *trigger* those two sit behind, which the
 * earlier fix left at 36px because its acceptance criteria named only the
 * pair - there were three 36px controls in this flow, not two. It is measured the same
 * way and asserted the same way, one `it.each` per label, and it is the same
 * proxy with the same limits rather than a second kind of test. The Chromium
 * figures: 36px to 44px at all three labels, with the row's own content box
 * unchanged at the 72px the `h-12` avatar sets, the three widths unchanged at
 * 111.1px, 106.7px and 76.6px, and Confirm still at 0% of the trigger's
 * footprint - 46px clear before the change, 42px after.
 *
 * What is assertable, and what is therefore asserted: the handler is not
 * reached on the first press, Cancel comes before Confirm in tree order, and
 * a second press on the control that now occupies the first slot cancels
 * instead of acting. That last one is the defect itself, minus the pixels -
 * the ordering is a DOM fact even where the position is not.
 *
 * The classes are asserted too, as a deliberate proxy for the measurements
 * above. An assertion on a class name is not an assertion about pixels; it
 * only fails loudly if someone reverts the padding or the gap without reading
 * why they are there.
 */

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Role } from "@prisma/client";
import { GroupMemberCard } from "./GroupMemberCard";
import { PublicUser } from "../../utils/types";
import { profileImageSpies } from "../../testing/profileImageStub";
import { recordInvalidations } from "../../testing/invalidationRecorder";

/**
 * `trpc` for `UserActionsMenu` only.
 *
 * Every test above renders without `showUserActions` and never reaches a hook,
 * which is why this file could do without a client until now and why the
 * default stays off. The menu's block confirmation mounts with the row, so the
 * moment the prop is on, `useQueryClient` and the `blocks.block` mutation both
 * run. `useTRPC()` hands back the recorder's real options proxy, and
 * `routeReactQueryToShape` sends each mutation to the stand-in below named by
 * its procedure path.
 *
 * `mockBlock` is declared below this and read from inside the stub body, not
 * captured at factory time - `jest.mock` is hoisted above both.
 */
const mockRecorder = recordInvalidations();

const mockedTrpc = {
  user: {
    blocks: {
      block: {
        useMutation: () => ({ mutate: mockBlock, isPending: false }),
      },
    },
    reports: {
      create: {
        useMutation: () => ({ mutate: jest.fn(), isPending: false }),
      },
    },
  },
};

jest.mock("../../utils/trpc", () => ({
  useTRPC: () => mockRecorder.trpc,
}));

jest.mock("@tanstack/react-query", () =>
  require("../../testing/reactQueryShapeMock").routeReactQueryToShape(
    () => mockedTrpc,
    () => mockRecorder.queryClient,
  ),
);

jest.mock("react-toastify/unstyled", () =>
  require("../../testing/toastStub").buildToastMock(),
);

/**
 * The avatar resolves through a presigned-URL query.
 *
 * Required by every test in this file, not only the avatar ones: the row draws
 * a `ProfileAvatar`, so `useProfileImage` runs on each render and reaches
 * `trpc.user.getPresignedDownloadUrl`, which the client stub above does not
 * carry. The default result - no picture, settled - is what the rows outside
 * the avatar block want anyway.
 */
jest.mock("../../utils/useProfileImage", () =>
  require("../../testing/profileImageStub").buildProfileImageMock(),
);

const mockBlock = jest.fn();

// `MenuItems anchor` positions through Floating UI, which observes the
// trigger once the menu opens. jsdom has neither `ResizeObserver` nor any
// layout for one to report; the same inert stand-in `UserActionsMenu.test.tsx`
// uses.
(global as { ResizeObserver: unknown }).ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

/**
 * A member row as `groups.me` returns one. Cast rather than filled in: the
 * card reads `preferredName`, `email` and `role` and nothing else.
 */
const MEMBER = {
  id: "alex",
  preferredName: "Alex",
  email: "alex@northeastern.edu",
  role: Role.RIDER,
  carpoolId: "group-1",
} as unknown as PublicUser;

const renderCard = (onAction: () => void, actionLabel = "Remove") =>
  render(
    <GroupMemberCard
      user={MEMBER}
      isCurrentUser={false}
      actionLabel={actionLabel}
      onAction={onAction}
      confirmPrompt="Remove Alex from the group?"
    />,
  );

describe("the destructive confirmation on a group member row", () => {
  it("does not reach the handler on the first press", async () => {
    const onAction = jest.fn();
    renderCard(onAction);

    await userEvent.click(screen.getByRole("button", { name: "Remove" }));

    expect(onAction).not.toHaveBeenCalled();
    expect(screen.getByText("Remove Alex from the group?")).toBeInTheDocument();
  });

  it("reaches the handler on the second press, when that press is Confirm", async () => {
    const onAction = jest.fn();
    renderCard(onAction);

    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));

    expect(onAction).toHaveBeenCalledTimes(1);
  });

  /*
   * The ordering half of the fix. The trigger is right-aligned in a
   * shrink-wrapped slot and the pair is stacked under `items-end`, so the
   * control in the *first* slot is the one a repeat press in the same place
   * lands on. Cancel has to be that control.
   *
   * Asserted as tree order because that is what jsdom can see. The Chromium
   * measurement behind it - that Confirm ends up with zero overlap of the
   * trigger's footprint at every one of the three labels - is in the
   * component's comment and cannot be reproduced here.
   */
  it("puts Cancel before Confirm in tree order", async () => {
    renderCard(jest.fn());

    await userEvent.click(screen.getByRole("button", { name: "Remove" }));

    const labels = screen
      .getAllByRole("button")
      .map((button) => button.textContent);

    expect(labels).toEqual(["Cancel", "Confirm"]);
  });

  /*
   * The hazard, stated without geometry: press the trigger, then press
   * whatever sits in the slot the trigger occupied. If that second press lands
   * on Confirm, the group is gone.
   */
  it("cancels rather than acts when the second press lands on the first control", async () => {
    const onAction = jest.fn();
    renderCard(onAction, "Delete Group");

    await userEvent.click(screen.getByRole("button", { name: "Delete Group" }));
    await userEvent.click(screen.getAllByRole("button")[0]);

    expect(onAction).not.toHaveBeenCalled();
    // Back to the trigger, so the two-step is still reachable rather than
    // merely unpressed.
    expect(
      screen.getByRole("button", { name: "Delete Group" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Remove Alex from the group?"),
    ).not.toBeInTheDocument();
  });

  it("returns to the trigger when Cancel is pressed, without acting", async () => {
    const onAction = jest.fn();
    renderCard(onAction);

    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(onAction).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Remove" })).toBeInTheDocument();
  });

  it("offers no action at all when the call site withholds one", () => {
    render(
      <GroupMemberCard
        user={MEMBER}
        isCurrentUser={false}
        confirmPrompt="Remove Alex from the group?"
      />,
    );

    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  it("refuses Confirm while a mutation is in flight", async () => {
    const onAction = jest.fn();
    render(
      <GroupMemberCard
        user={MEMBER}
        isCurrentUser={false}
        actionLabel="Remove"
        onAction={onAction}
        confirmPrompt="Remove Alex from the group?"
        disabled
      />,
    );

    // The trigger is disabled too, so the confirming state is reached by the
    // only route a user has - and cannot be, which is the intended behaviour.
    const trigger = screen.getByRole("button", { name: "Remove" });
    expect(trigger).toBeDisabled();

    await userEvent.click(trigger);

    expect(onAction).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: "Confirm" }),
    ).not.toBeInTheDocument();
  });

  /*
   * A proxy for the Chromium measurements, and only a proxy. `p-3` is the
   * 44px - 12 + 20 + 12 - and `gap-6` the 24px; the column is what keeps
   * Confirm clear of the trigger's footprint. None of those three facts is
   * observable in jsdom, so this asserts the inputs to them instead, and
   * fails if someone shrinks the padding or re-flattens the pair into a row
   * without reading the comment that explains why they are not.
   */
  it("keeps the classes the 44px and 24px measurements depend on", async () => {
    renderCard(jest.fn());

    await userEvent.click(screen.getByRole("button", { name: "Remove" }));

    const cancel = screen.getByRole("button", { name: "Cancel" });
    const confirm = screen.getByRole("button", { name: "Confirm" });

    expect(cancel).toHaveClass("p-3", "text-sm");
    expect(confirm).toHaveClass("p-3", "text-sm");

    const pair = cancel.parentElement;
    expect(pair).toHaveClass("flex", "flex-col", "gap-6");
    expect(confirm.parentElement).toBe(pair);
  });

  /*
   * The same proxy for the trigger, raised from 36px to the same 44px.
   * `py-2` is the 36px and `p-3` the 44px, so the negative half
   * matters as much as the positive one: `p-3` alongside a leftover `py-2`
   * would still measure 36, since both set `padding-block` and the later
   * declaration in the stylesheet wins rather than the one written last in
   * the class attribute.
   *
   * `px-3` is asserted absent for the same reason and one more: the trigger's
   * horizontal padding has to stay 12px for the name beside it to clip no
   * further than it did, and `p-3` is what now supplies that. Measured at
   * 375px, the three labels stay 111.1px, 106.7px and 76.6px wide across the
   * change, and the name's clipped overflow stays 32px, 23px and 0px.
   */
  it.each(["Delete Group", "Leave Group", "Remove"])(
    "keeps the trigger's 44px padding class for %s",
    (actionLabel) => {
      renderCard(jest.fn(), actionLabel);

      const trigger = screen.getByRole("button", { name: actionLabel });

      expect(trigger).toHaveClass("p-3", "text-sm");
      expect(trigger).not.toHaveClass("py-2");
      expect(trigger).not.toHaveClass("px-3");
    },
  );
});

/**
 * Report and Block on a group member's row.
 *
 * Until this, `UserActionsMenu` was on the user cards and the conversation
 * header and nowhere else, so acting against someone you are actually sharing
 * a car with meant navigating back to the thread.
 *
 * What is assertable here is reachability and wiring. The geometry half - that
 * the new 44px trigger does not put Confirm back inside a footprint the last
 * fix cleared - is a Chromium measurement recorded in the component's comment,
 * for the reasons the header of this file gives. The class proxy below is a
 * proxy, as the ones above are.
 */
describe("the report and block menu on a group member row", () => {
  const renderRow = (props: Partial<Parameters<typeof GroupMemberCard>[0]>) =>
    render(
      <GroupMemberCard
        user={MEMBER}
        isCurrentUser={false}
        confirmPrompt="Remove Alex from the group?"
        {...props}
      />,
    );

  it("is not drawn unless the call site asks for it", () => {
    renderRow({});

    expect(
      screen.queryByRole("button", { name: /more actions/i }),
    ).not.toBeInTheDocument();
  });

  it("names its trigger after the member", () => {
    renderRow({ showUserActions: true });

    expect(
      screen.getByRole("button", { name: "More actions for Alex" }),
    ).toBeInTheDocument();
  });

  /*
   * The reader's own row. `applyBlock` refuses a self-block with
   * `BAD_REQUEST` and a self-report is as meaningless, so the card withholds
   * the menu rather than drawing two controls that cannot succeed - and the
   * list passes `showUserActions` to every row including the caller's, so this
   * guard is the only thing standing between them.
   */
  it("is withheld from the reader's own row even when the call site asks", () => {
    renderRow({ showUserActions: true, isCurrentUser: true });

    expect(
      screen.queryByRole("button", { name: /more actions/i }),
    ).not.toBeInTheDocument();
  });

  it("offers Report and Block", async () => {
    renderRow({ showUserActions: true });

    await userEvent.click(
      screen.getByRole("button", { name: "More actions for Alex" }),
    );

    expect(
      await screen.findByRole("menuitem", { name: "Report" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Block" })).toBeInTheDocument();
  });

  /*
   * The `userId` half of the wiring, which no accessible name exposes: the
   * only way to see which id the card handed down is to drive a block all the
   * way to the mutation. A row passing `curUser.id`, or the group id, would
   * name its trigger "Alex" exactly the same way.
   */
  it("sends this member's id when a block is confirmed", async () => {
    renderRow({ showUserActions: true });

    const user = userEvent.setup();
    await user.click(
      screen.getByRole("button", { name: "More actions for Alex" }),
    );
    await user.click(await screen.findByRole("menuitem", { name: "Block" }));
    const dialog = await screen.findByRole("dialog", { name: "Block Alex?" });
    await user.click(within(dialog).getByRole("button", { name: "Block" }));

    expect(mockBlock).toHaveBeenCalledTimes(1);
    expect(mockBlock).toHaveBeenCalledWith({ userId: MEMBER.id });
  });

  /*
   * The second way the menu and the confirmation can collide, and the one no
   * clearance figure can see: `MenuItems` is portaled with `anchor="bottom
   * end"` and is 176px wide, so an open panel is drawn straight over the
   * Confirm button 12px to the trigger's left. Opening the menu dismisses the
   * confirmation rather than stacking the two.
   *
   * jsdom cannot see the overlap - it does no layout - but it can see the
   * state, and the state is what the fix is.
   *
   * **Nothing here is asserted by role while the menu is open**, and the first
   * draft of this test was wrong for exactly that reason. Headless UI's `Menu`
   * is modal: an open panel marks the rest of the document inert, so every
   * `queryByRole` outside it resolves to nothing whether the fix is present or
   * not, and `not.toBeInTheDocument()` would hold against a component that had
   * never closed anything. `getByText` is a plain DOM query and is unaffected,
   * which is why the prompt is what the open-menu assertion reads. The role
   * queries happen after Escape, where they mean what they say - and the
   * `getByRole` for Remove there is the positive control that proves the tree
   * is visible again rather than still inert.
   */
  it("dismisses a pending confirmation rather than drawing the menu over it", async () => {
    const onAction = jest.fn();
    renderRow({ showUserActions: true, actionLabel: "Remove", onAction });

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    expect(screen.getByText("Remove Alex from the group?")).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "More actions for Alex" }),
    );

    // The menu did open: cancelling the confirmation is not instead of what
    // the press was for.
    expect(
      await screen.findByRole("menuitem", { name: "Report" }),
    ).toBeInTheDocument();
    // DOM-level, so the open menu's inertness cannot answer it vacuously.
    expect(
      screen.queryByText("Remove Alex from the group?"),
    ).not.toBeInTheDocument();

    await user.keyboard("{Escape}");

    // Back to one control, and the two-step still reachable rather than merely
    // closed. `onAction` uncalled separates "the confirmation closed" from
    // "the confirmation fired", which both remove the prompt.
    expect(screen.getByRole("button", { name: "Remove" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Confirm" }),
    ).not.toBeInTheDocument();
    expect(onAction).not.toHaveBeenCalled();
  });

  /*
   * A proxy for the Chromium measurement, in the same spirit as the `p-3` and
   * `gap-6` assertions above and with the same limits.
   *
   * `self-start` is what keeps the trigger at the top of the row rather than
   * centred in it. Centred, its bottom edge lands exactly on Confirm's top
   * edge once the action slot grows into its confirming column - zero
   * clearance. This fails loudly if someone takes it off to make the row look
   * evenly aligned, which is precisely what it costs.
   */
  it("keeps the alignment class that holds the trigger clear of Confirm", async () => {
    renderRow({
      showUserActions: true,
      actionLabel: "Remove",
      onAction: jest.fn(),
    });

    await userEvent.click(screen.getByRole("button", { name: "Remove" }));

    const trigger = screen.getByRole("button", {
      name: "More actions for Alex",
    });

    expect(trigger.parentElement).toHaveClass("self-start");
    expect(screen.getByRole("button", { name: "Confirm" })).toBeInTheDocument();
  });
});

/**
 * The member's profile picture on their row.
 *
 * This row used to draw a grey circle holding the first letter of the member's
 * preferred name - the only avatar surface in the app that ignored the
 * uploaded picture, and the only one whose "no picture" state was a letter
 * rather than the `AiOutlineUser` icon every other surface shows. SCRUM-666
 * settled that explicitly in favour of the icon: the same person now looks the
 * same on every screen, at the cost of a picture-less group reading as a
 * column of identical icons rather than distinct letters.
 *
 * `ProfileAvatar` owns the three branches and `ProfileAvatar.test.tsx` owns
 * proving they are right. What is left for this file is the wiring the card is
 * responsible for: that the hook is asked for *this* member, and that all
 * three branches keep the 48px box the row's measured geometry is built on.
 *
 * The class assertions are the same proxy the blocks above use, and carry the
 * same limit - jsdom resolves no Tailwind and lays nothing out, so `h-12 w-12`
 * on an element is a claim about the source, not about pixels. The pixels were
 * re-measured in Chromium against the compiled stylesheet; the figures are in
 * the component's own comment.
 */
describe("the member's avatar", () => {
  /** What the hook reports; merged over a settled, picture-less default. */
  const hookReturns = (result: {
    profileImageUrl?: string | null;
    isLoading?: boolean;
    imageLoadError?: boolean;
  }) =>
    profileImageSpies().useProfileImage.mockReturnValue({
      profileImageUrl: null,
      isLoading: false,
      imageLoadError: false,
      ...result,
    });

  /*
   * `resetProfileImageSpies` clears calls but leaves implementations, so a
   * `mockReturnValue` set by one test would otherwise outlive it.
   */
  beforeEach(() => {
    hookReturns({});
  });

  /**
   * The "no picture" icon, by element rather than by role: it is an
   * `AiOutlineUser`, and react-icons renders a bare `svg` with no `role` and
   * no accessible name, so `getByRole` has nothing to match.
   *
   * The row renders no other `svg` while `showUserActions` is off, which is
   * how every test below renders it. `UserActionsMenu`'s trigger is the one
   * other `svg` the card can produce, and it is absent here.
   */
  const fallbackIcon = () => document.querySelector("svg");

  const renderMemberRow = () =>
    render(
      <GroupMemberCard
        user={MEMBER}
        isCurrentUser={false}
        actionLabel="Remove"
        onAction={jest.fn()}
        confirmPrompt="Remove Alex from the group?"
      />,
    );

  it("draws the member's picture when they have one", () => {
    hookReturns({ profileImageUrl: "https://s3.example/alex.jpg" });
    renderMemberRow();

    expect(screen.getByAltText("Alex's Profile Image")).toBeInTheDocument();
    expect(fallbackIcon()).not.toBeInTheDocument();
  });

  it("draws the fallback icon when the member has no picture", () => {
    renderMemberRow();

    expect(fallbackIcon()).toBeInTheDocument();
    expect(
      screen.queryByAltText("Alex's Profile Image"),
    ).not.toBeInTheDocument();
  });

  /*
   * The acceptance criterion this pins: a row must not flash the fallback on
   * its way to a picture. A member who has one should go placeholder ->
   * picture, never placeholder -> icon -> picture, and the icon being absent
   * here is what rules the middle state out.
   */
  it("covers the window with the neutral placeholder while the URL resolves", () => {
    hookReturns({ isLoading: true });
    renderMemberRow();

    expect(document.querySelector("div.h-12.w-12")).toBeInTheDocument();
    expect(fallbackIcon()).not.toBeInTheDocument();
    expect(
      screen.queryByAltText("Alex's Profile Image"),
    ).not.toBeInTheDocument();
  });

  /*
   * The mistake a list component makes with this hook: passing the signed-in
   * user - or nothing, which the hook reads as the signed-in user - so every
   * row in the group draws the reader's own face.
   */
  it("asks for this member's picture rather than the reader's own", () => {
    renderMemberRow();

    expect(profileImageSpies().useProfileImage).toHaveBeenCalledWith("alex", {
      enabled: undefined,
    });
  });

  /*
   * The row's content box is 48px, set by this avatar, and the 44px
   * destructive trigger measured in SCRUM-480 fits inside it. All three
   * branches have to hold that box, or the row's height becomes a function of
   * whether a picture has loaded yet.
   */
  it.each([
    ["the placeholder", { isLoading: true }, "div.h-12.w-12"],
    ["the fallback icon", {}, "svg.h-12.w-12"],
    [
      "the picture",
      { profileImageUrl: "https://s3.example/alex.jpg" },
      "img.h-12.w-12",
    ],
  ])(
    "keeps %s inside the 48px box the row is measured on",
    (_label, result, selector) => {
      hookReturns(result);
      renderMemberRow();

      expect(document.querySelector(selector as string)).toBeInTheDocument();
    },
  );
});
