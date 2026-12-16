import {
  shouldShowCommunityIntro,
  type CommunityIntroInputs,
} from "./communityIntro";

/**
 * Every combination of the four inputs, written out rather than generated, so
 * the expected column is a statement someone wrote down and not a restatement
 * of the function under test. Exactly one row shows the introduction.
 */
const cases: Array<[CommunityIntroInputs, boolean]> = [
  // Flag on, onboarded, tour finished: shown only until it has been seen.
  [
    {
      communityEnabled: true,
      isOnboarded: true,
      tutorialCompleted: true,
      communityIntroSeen: false,
    },
    true,
  ],
  [
    {
      communityEnabled: true,
      isOnboarded: true,
      tutorialCompleted: true,
      communityIntroSeen: true,
    },
    false,
  ],
  // Flag on, tour still owed: the tour's own Community step covers it.
  [
    {
      communityEnabled: true,
      isOnboarded: true,
      tutorialCompleted: false,
      communityIntroSeen: false,
    },
    false,
  ],
  [
    {
      communityEnabled: true,
      isOnboarded: true,
      tutorialCompleted: false,
      communityIntroSeen: true,
    },
    false,
  ],
  // Flag on, not onboarded: the map page is not where they are yet.
  [
    {
      communityEnabled: true,
      isOnboarded: false,
      tutorialCompleted: true,
      communityIntroSeen: false,
    },
    false,
  ],
  [
    {
      communityEnabled: true,
      isOnboarded: false,
      tutorialCompleted: true,
      communityIntroSeen: true,
    },
    false,
  ],
  [
    {
      communityEnabled: true,
      isOnboarded: false,
      tutorialCompleted: false,
      communityIntroSeen: false,
    },
    false,
  ],
  [
    {
      communityEnabled: true,
      isOnboarded: false,
      tutorialCompleted: false,
      communityIntroSeen: true,
    },
    false,
  ],
  // Flag off: never, whatever the user's state.
  [
    {
      communityEnabled: false,
      isOnboarded: true,
      tutorialCompleted: true,
      communityIntroSeen: false,
    },
    false,
  ],
  [
    {
      communityEnabled: false,
      isOnboarded: true,
      tutorialCompleted: true,
      communityIntroSeen: true,
    },
    false,
  ],
  [
    {
      communityEnabled: false,
      isOnboarded: true,
      tutorialCompleted: false,
      communityIntroSeen: false,
    },
    false,
  ],
  [
    {
      communityEnabled: false,
      isOnboarded: true,
      tutorialCompleted: false,
      communityIntroSeen: true,
    },
    false,
  ],
  [
    {
      communityEnabled: false,
      isOnboarded: false,
      tutorialCompleted: true,
      communityIntroSeen: false,
    },
    false,
  ],
  [
    {
      communityEnabled: false,
      isOnboarded: false,
      tutorialCompleted: true,
      communityIntroSeen: true,
    },
    false,
  ],
  [
    {
      communityEnabled: false,
      isOnboarded: false,
      tutorialCompleted: false,
      communityIntroSeen: false,
    },
    false,
  ],
  [
    {
      communityEnabled: false,
      isOnboarded: false,
      tutorialCompleted: false,
      communityIntroSeen: true,
    },
    false,
  ],
];

describe("shouldShowCommunityIntro", () => {
  it("covers every combination of its four inputs exactly once", () => {
    const keys = new Set(cases.map(([inputs]) => JSON.stringify(inputs)));
    expect(keys.size).toBe(16);
  });

  it.each(cases)("%o → %s", (inputs, expected) => {
    expect(shouldShowCommunityIntro(inputs)).toBe(expected);
  });
});
