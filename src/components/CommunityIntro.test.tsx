/**
 * The one-step Community introduction (SCRUM-862), and the two things it must
 * get right about recording that it was seen: **every** dismissal records it
 * exactly once, and React tearing the popover down records nothing.
 *
 * The second half is the same hazard `WelcomeTutorial.test.tsx` documents in
 * full (SCRUM-527). driver.js's public `destroy()` skips `onDestroyStarted`
 * but still fires `onDestroyed`, so an effect cleanup that calls it reaches
 * whatever `onDestroyed` is wired to. The driver.js fake below is that file's
 * fake, for the same reason: the risk is in the interaction between React's
 * effect lifecycle and driver.js's teardown, so the fake has to reproduce the
 * teardown faithfully or these tests prove nothing.
 *
 * Done, ✕, Escape and an overlay click are all driver.js's guarded `h(true)`
 * path, which runs `onDestroyStarted` and nothing else, so
 * `simulateGuardedExit` stands for every one of them. `simulateCloseButton`
 * is kept separately because a configured `onCloseClick` would take the ✕ off
 * that path, and the test asserts it has not.
 *
 * Construction counts are asserted with StrictMode off, which is what
 * production runs. The StrictMode block asserts what survives its
 * double-invoke: one live popover and nothing recorded.
 */

import { act, configure, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useSession } from "next-auth/react";
import { trpcSpies } from "../testing/trpcHarness";
import useIsMobile from "../utils/useIsMobile";
import CommunityIntro, { COMMUNITY_INTRO_ANCHORS } from "./CommunityIntro";
import {
  COMMUNITY_STEP_DESCRIPTION,
  COMMUNITY_STEP_TITLE,
} from "./WelcomeTutorial";

interface FakeDriver {
  config: Record<string, any>;
  destroyed: boolean;
  drive: jest.Mock;
  destroy: jest.Mock;
  /** driver.js `h(true)`: Done, Escape, an overlay click, or the default ✕. */
  simulateGuardedExit: () => void;
  /** The popover's ✕, which a configured `onCloseClick` takes over. */
  simulateCloseButton: () => void;
}

const mockDriverInstances: FakeDriver[] = [];

jest.mock("driver.js", () => ({
  driver: jest.fn((config: Record<string, any>) => {
    const instance: FakeDriver = {
      config,
      destroyed: false,
      drive: jest.fn(),
      destroy: jest.fn(() => {
        // `h(false)`: no `onDestroyStarted`, but `onDestroyed` still fires.
        instance.destroyed = true;
        config.onDestroyed?.(undefined, undefined, {});
      }),
      simulateGuardedExit: () => {
        config.onDestroyStarted?.(undefined, undefined, {});
      },
      simulateCloseButton: () => {
        if (config.onCloseClick) {
          config.onCloseClick(undefined, undefined, {});
        } else {
          instance.simulateGuardedExit();
        }
      },
    };
    mockDriverInstances.push(instance);
    return instance;
  }),
}));

jest.mock("driver.js/dist/driver.css", () => ({}));

jest.mock("next-auth/react", () =>
  require("../testing/nextAuthStub").buildNextAuthMock(),
);

jest.mock("../utils/useIsMobile", () => ({
  __esModule: true,
  default: jest.fn(),
}));

// `WelcomeTutorial`, which this imports its copy from, imports the toast
// module. Stubbed so the import has no side effects, and so the error case
// can assert that no toast is raised.
jest.mock("react-toastify/unstyled", () =>
  require("../testing/toastStub").buildToastMock(),
);

/**
 * The real `useMutation`, through `testing/trpcHarness.ts`, so `onSuccess`
 * and `onError` fire on React Query's own timeline and `mutationFn` counts
 * mutations the client actually ran. See `WelcomeTutorial.test.tsx`.
 */
jest.mock("../utils/trpc", () =>
  require("../testing/trpcHarness").buildTrpcMock({
    "user.completeCommunityIntro": {
      mutation: async () => ({ stamped: true }),
    },
  }),
);

const mockedUseSession = useSession as unknown as jest.Mock;
const mockedUseIsMobile = useIsMobile as unknown as jest.Mock;

const completeIntro = () => trpcSpies("user.completeCommunityIntro").mutationFn;

/**
 * Lets a fired mutation reach its `mutationFn` and its callbacks run. It is
 * also what keeps the negative cases honest: "recorded nothing" is trivially
 * true at the instant a trigger returns.
 */
const settleMutations = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

const totalDriveCalls = () =>
  mockDriverInstances.reduce((n, d) => n + d.drive.mock.calls.length, 0);

const liveInstances = () => mockDriverInstances.filter((d) => !d.destroyed);

const currentDriver = () =>
  mockDriverInstances[mockDriverInstances.length - 1] as FakeDriver;

/** The one step the introduction is built with. */
const onlyStep = () => {
  const steps = currentDriver().config.steps as Array<Record<string, any>>;
  expect(steps).toHaveLength(1);
  return steps[0] as Record<string, any>;
};

const Harness: React.FC<{ tick: number; onComplete?: () => void }> = ({
  onComplete,
}) => <CommunityIntro onComplete={onComplete} />;

const renderHarness = (onComplete?: () => void) => {
  const client = new QueryClient();
  const tree = (tick: number) => (
    <QueryClientProvider client={client}>
      <Harness tick={tick} onComplete={onComplete} />
    </QueryClientProvider>
  );
  const result = render(tree(0));
  return {
    ...result,
    rerender: (tick: number) => result.rerender(tree(tick)),
  };
};

let confirmSpy: jest.SpyInstance<boolean, [message?: string]>;
let sessionUpdate: jest.Mock;

beforeEach(() => {
  mockDriverInstances.length = 0;
  jest.clearAllMocks();

  mockedUseIsMobile.mockReturnValue(false);
  sessionUpdate = jest.fn(async () => null);
  mockedUseSession.mockReturnValue({
    data: { user: { name: "Ada Lovelace" } },
    update: sessionUpdate,
  });
  confirmSpy = jest.spyOn(window, "confirm").mockReturnValue(true);
});

afterEach(() => {
  confirmSpy.mockRestore();
});

describe.each([
  ["desktop", false, COMMUNITY_INTRO_ANCHORS.desktop],
  ["mobile", true, COMMUNITY_INTRO_ANCHORS.mobile],
])("CommunityIntro on %s (StrictMode off)", (_platform, isMobile, anchor) => {
  beforeEach(() => {
    configure({ reactStrictMode: false });
    mockedUseIsMobile.mockReturnValue(isMobile);
  });

  afterEach(() => {
    configure({ reactStrictMode: true });
  });

  it("anchors its single step to the Community entry the tour's own Community step uses", () => {
    renderHarness();
    expect(onlyStep().element).toBe(anchor);
  });

  it("says what the tour's flag-on Community step says", () => {
    renderHarness();
    expect(onlyStep().popover).toMatchObject({
      title: COMMUNITY_STEP_TITLE,
      description: COMMUNITY_STEP_DESCRIPTION,
    });
  });

  it("shows Done and the ✕, with driver.js's own Done label and no progress counter", () => {
    renderHarness();
    const { popover } = onlyStep();
    expect(popover.showButtons).toEqual(["next", "close"]);
    expect(popover).not.toHaveProperty("nextBtnText");
    expect(currentDriver().config.showProgress).toBe(false);
  });

  it("leaves the ✕ on driver.js's guarded path rather than replacing it", () => {
    renderHarness();
    expect(currentDriver().config).not.toHaveProperty("onCloseClick");
  });

  it("builds exactly one popover and drives it once, however often the parent re-renders", async () => {
    const { rerender } = renderHarness();

    for (let tick = 1; tick <= 5; tick++) {
      rerender(tick);
    }
    await settleMutations();

    expect(mockDriverInstances).toHaveLength(1);
    expect(totalDriveCalls()).toBe(1);
    expect(completeIntro()).not.toHaveBeenCalled();
  });

  it("records the introduction exactly once when dismissed with Done or Escape, without asking to confirm", async () => {
    const onComplete = jest.fn();
    renderHarness(onComplete);
    const popover = currentDriver();

    popover.simulateGuardedExit();
    await settleMutations();

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(popover.destroyed).toBe(true);
    expect(completeIntro()).toHaveBeenCalledTimes(1);
    // The session refresh is what keeps the page from offering it again.
    expect(sessionUpdate).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("records the introduction exactly once when dismissed with the ✕, without asking to confirm", async () => {
    renderHarness();
    const popover = currentDriver();

    popover.simulateCloseButton();
    await settleMutations();

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(popover.destroyed).toBe(true);
    expect(completeIntro()).toHaveBeenCalledTimes(1);
  });

  it("records nothing when unmounted before it is dismissed", async () => {
    const { unmount } = renderHarness();
    const popover = currentDriver();

    unmount();
    await settleMutations();

    expect(popover.destroy).toHaveBeenCalled();
    expect(completeIntro()).not.toHaveBeenCalled();
  });

  it("records once when torn down twice in one tick", async () => {
    renderHarness();
    const popover = currentDriver();

    popover.simulateGuardedExit();
    popover.destroy();
    await settleMutations();

    expect(completeIntro()).toHaveBeenCalledTimes(1);
  });

  it("does not report completion, or raise a toast, when recording fails", async () => {
    const { toast } = jest.requireMock("react-toastify/unstyled") as {
      toast: { error: jest.Mock };
    };
    const consoleError = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    completeIntro().mockRejectedValueOnce(new Error("database unavailable"));
    const onComplete = jest.fn();
    renderHarness(onComplete);

    currentDriver().simulateGuardedExit();
    await settleMutations();

    expect(completeIntro()).toHaveBeenCalledTimes(1);
    expect(onComplete).not.toHaveBeenCalled();
    expect(sessionUpdate).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });
});

describe("CommunityIntro under StrictMode", () => {
  // `jest.setup.dom.ts` already turns StrictMode on.

  it("leaves exactly one live popover and records nothing on mount", async () => {
    renderHarness();
    await settleMutations();

    expect(liveInstances()).toHaveLength(1);
    expect(completeIntro()).not.toHaveBeenCalled();
  });

  it("records nothing on unmount", async () => {
    const { unmount } = renderHarness();

    unmount();
    await settleMutations();

    expect(liveInstances()).toHaveLength(0);
    expect(completeIntro()).not.toHaveBeenCalled();
  });

  it("still records exactly once when the surviving popover is dismissed", async () => {
    renderHarness();
    const [live] = liveInstances();

    live!.simulateGuardedExit();
    await settleMutations();

    expect(completeIntro()).toHaveBeenCalledTimes(1);
  });
});

describe("CommunityIntro without a signed-in user", () => {
  it("builds no popover at all", async () => {
    mockedUseSession.mockReturnValue({ data: null, update: jest.fn() });
    renderHarness();
    await settleMutations();

    expect(mockDriverInstances).toHaveLength(0);
    expect(completeIntro()).not.toHaveBeenCalled();
  });
});
