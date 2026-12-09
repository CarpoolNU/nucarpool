import { buildCsvExportFiles, exportStamp } from "../adminExportFiles";
import type { AdminReportDataset } from "../types";
import {
  FIXTURE_NOW,
  reportDatasetFixture,
} from "../../testing/reportDatasetFixture";
import { csvValueFor, printedMatchesCsv } from "../../testing/reportCsvTrace";
import { ratioText, shareText } from "./derived";
import {
  buildObservations,
  evaluateObservations,
  OBSERVATION_IDS,
  type Observation,
  type ObservationId,
  type ObservationResult,
} from "./observations";

/**
 * The report's observation rules (SCRUM-838): each rule's wording, its
 * suppression, its population and qualifiers, and that every number it
 * quotes traces to the CSV cell of the same export.
 */

const stamp = exportStamp(FIXTURE_NOW);

const copy = (dataset: AdminReportDataset): AdminReportDataset =>
  JSON.parse(JSON.stringify(dataset));

/** The fixture with a well-formed last-seen split, so every rule can print. */
const healthy = (options: { days?: number; cities?: number } = {}) => {
  const dataset = copy(reportDatasetFixture({ days: 30, ...options }));
  dataset.campaign.current.lastSeen.beyondMaxAge = 0;
  dataset.campaign.current.lastSeen.noSession += 150;
  return dataset;
};

const byId = (results: ObservationResult[]) =>
  Object.fromEntries(results.map((result) => [result.id, result])) as Record<
    ObservationId,
    ObservationResult
  >;

const textOf = (dataset: AdminReportDataset, id: ObservationId) =>
  byId(evaluateObservations(dataset))[id].observation?.text ?? null;

const suppressionOf = (dataset: AdminReportDataset, id: ObservationId) =>
  byId(evaluateObservations(dataset))[id].suppressed;

describe("the wording of each rule", () => {
  it("states each observation for a populated dataset", () => {
    expect(buildObservations(healthy()).map((o) => [o.id, o.text])).toEqual([
      [
        "onboarding",
        "3,410 of 4,012 counted users have completed onboarding, 85.0%. Current snapshot, staff excluded.",
      ],
      [
        "liveRidersPerDriver",
        "480 riders and 288 drivers have a live search, about 1.7 riders per driver. Current snapshot, staff excluded.",
      ],
      [
        "twoWayConversations",
        "912 of 3,228 conversations with messages have messages from both people, 28.3%. Current snapshot, staff excluded, surviving records.",
      ],
      [
        "lastSeen",
        "Of 4,012 counted users, 15.0% were last seen within 7 days and 33.6% within 30 days. Current snapshot, staff excluded, estimated.",
      ],
      [
        "strandedCity",
        "Town 003 has 8 riders with a live search and no driver. Current snapshot, staff included.",
      ],
    ]);
  });

  it("drops 'about' when the ratio is exact, and agrees in number", () => {
    const dataset = healthy();
    dataset.campaign.current.liveSearch.RIDER = 1;
    dataset.campaign.current.liveSearch.DRIVER = 1;
    expect(textOf(dataset, "liveRidersPerDriver")).toBe(
      "1 rider and 1 driver have a live search, 1.0 riders per driver. Current snapshot, staff excluded.",
    );
  });

  it("says 'has' for one onboarded user and one two-way conversation", () => {
    const dataset = healthy();
    dataset.campaign.current.onboardedUsers = 1;
    dataset.campaign.current.conversations = { withMessages: 1, twoWay: 1 };
    expect(textOf(dataset, "onboarding")).toBe(
      "1 of 4,012 counted users has completed onboarding, under 0.1%. Current snapshot, staff excluded.",
    );
    expect(textOf(dataset, "twoWayConversations")).toBe(
      "1 of 1 conversation with messages has messages from both people, 100%. Current snapshot, staff excluded, surviving records.",
    );
  });

  it("states riders waiting with no live driver instead of a ratio", () => {
    const dataset = healthy();
    dataset.campaign.current.liveSearch.DRIVER = 0;
    const results = byId(evaluateObservations(dataset));
    expect(results.liveRidersPerDriver.suppressed).toBe("zero-denominator");
    expect(results.liveRidersNoDriver.observation?.text).toBe(
      "480 riders have a live search and no driver does. Current snapshot, staff excluded.",
    );
    dataset.campaign.current.liveSearch.RIDER = 1;
    expect(textOf(dataset, "liveRidersNoDriver")).toBe(
      "1 rider has a live search and no driver does. Current snapshot, staff excluded.",
    );
  });

  it("is deterministic", () => {
    expect(buildObservations(healthy())).toEqual(buildObservations(healthy()));
  });
});

describe("suppression", () => {
  it("prints nothing for an empty database, each for a stated reason", () => {
    const empty = reportDatasetFixture({ days: 30, empty: true });
    expect(buildObservations(empty)).toEqual([]);
    expect(
      Object.fromEntries(
        evaluateObservations(empty).map((r) => [r.id, r.suppressed]),
      ),
    ).toEqual({
      onboarding: "zero-denominator",
      liveRidersPerDriver: "zero-denominator",
      liveRidersNoDriver: "not-applicable",
      twoWayConversations: "zero-denominator",
      lastSeen: "zero-denominator",
      strandedCity: "not-applicable",
    });
  });

  it("suppresses an observation whose figure has a zero denominator", () => {
    const dataset = healthy();
    dataset.campaign.current.conversations = { withMessages: 0, twoWay: 0 };
    expect(suppressionOf(dataset, "twoWayConversations")).toBe(
      "zero-denominator",
    );
  });

  it("suppresses an observation whose data is missing", () => {
    const dataset = healthy() as unknown as {
      campaign: { current: Record<string, unknown> };
      legacyStats: Record<string, unknown>;
    };
    delete dataset.campaign.current.onboardedUsers;
    delete dataset.campaign.current.liveSearch;
    delete dataset.campaign.current.lastSeen;
    delete dataset.legacyStats.supplyByCity;
    const results = byId(
      evaluateObservations(dataset as unknown as AdminReportDataset),
    );
    expect(results.onboarding.suppressed).toBe("missing-data");
    expect(results.liveRidersPerDriver.suppressed).toBe("missing-data");
    expect(results.liveRidersNoDriver.suppressed).toBe("missing-data");
    expect(results.lastSeen.suppressed).toBe("missing-data");
    expect(results.strandedCity.suppressed).toBe("missing-data");
    // What is present still prints.
    expect(results.twoWayConversations.observation).not.toBeNull();
  });

  it("suppresses a count that is not a whole number", () => {
    const dataset = healthy();
    dataset.campaign.current.countedUsers = Number.NaN;
    expect(suppressionOf(dataset, "onboarding")).toBe("missing-data");
    expect(suppressionOf(dataset, "lastSeen")).toBe("missing-data");
  });

  it("suppresses last seen while users sit beyond the session lifetime", () => {
    // The fixture as built carries 150 such users.
    const dataset = reportDatasetFixture({ days: 30 });
    expect(suppressionOf(dataset, "lastSeen")).toBe("inconsistent-data");
    expect(buildObservations(dataset).some((o) => o.id === "lastSeen")).toBe(
      false,
    );
  });

  it("suppresses last seen when the buckets do not sum to counted users", () => {
    const dataset = healthy();
    dataset.campaign.current.countedUsers += 1;
    dataset.campaign.current.onboardedUsers = 0;
    expect(suppressionOf(dataset, "lastSeen")).toBe("inconsistent-data");
    expect(suppressionOf(dataset, "onboarding")).toBeNull();
  });

  it("suppresses a share whose part exceeds its whole", () => {
    const dataset = healthy();
    dataset.campaign.current.onboardedUsers =
      dataset.campaign.current.countedUsers + 1;
    expect(suppressionOf(dataset, "onboarding")).toBe("inconsistent-data");
  });

  it("skips the Unknown and Other buckets, which are not cities", () => {
    const dataset = healthy();
    dataset.legacyStats.supplyByCity = dataset.legacyStats.supplyByCity.map(
      (row) => (row.kind === "city" ? { ...row, stranded: false } : row),
    );
    // The fixture's Unknown bucket has riders and no driver.
    expect(
      dataset.legacyStats.supplyByCity.some(
        (row) => row.kind === "unknown" && row.stranded,
      ),
    ).toBe(true);
    expect(suppressionOf(dataset, "strandedCity")).toBe("not-applicable");
  });

  it("does not quote a city whose flag contradicts its counts", () => {
    const dataset = healthy();
    const row = dataset.legacyStats.supplyByCity.find(
      (city) => city.kind === "city" && !city.stranded && city.drivers > 0,
    )!;
    row.stranded = true;
    expect(suppressionOf(dataset, "strandedCity")).toBe("inconsistent-data");
  });
});

// ---------------------------------------------------------------------------
// Every number traces to its CSV cell
// ---------------------------------------------------------------------------

const VARIANTS: [string, () => AdminReportDataset][] = [
  ["populated, 30 days", () => healthy()],
  ["populated, 1 day", () => healthy({ days: 1 })],
  [
    "populated, 366 days, 200 cities",
    () => healthy({ days: 366, cities: 200 }),
  ],
  ["the fixture as built", () => reportDatasetFixture({ days: 90 })],
  [
    "no live driver",
    () => {
      const dataset = healthy();
      dataset.campaign.current.liveSearch.DRIVER = 0;
      return dataset;
    },
  ],
  [
    "large counts",
    () => {
      const dataset = healthy();
      const current = dataset.campaign.current;
      current.countedUsers *= 1000;
      current.onboardedUsers *= 1000;
      current.lastSeen = {
        under1Day: current.lastSeen.under1Day * 1000,
        days1To7: current.lastSeen.days1To7 * 1000,
        days7To14: current.lastSeen.days7To14 * 1000,
        days14To30: current.lastSeen.days14To30 * 1000,
        lapsed: current.lastSeen.lapsed * 1000,
        beyondMaxAge: 0,
        noSession: current.lastSeen.noSession * 1000,
      };
      current.liveSearch.RIDER = 12_345;
      return dataset;
    },
  ],
];

/** Digits that are part of a definition's wording, not a measurement. */
const LABEL_DIGITS = /\b(7|30) days\b/g;

/** The text with every quote cut out, in order; throws if one is absent. */
const unquoted = (observation: Observation) => {
  let rest = observation.text;
  let from = 0;
  for (const quote of observation.quotes) {
    const at = rest.indexOf(quote.text, from);
    if (at === -1) {
      throw new Error(`"${quote.text}" not found in "${observation.text}"`);
    }
    rest = `${rest.slice(0, at)}\u0000${rest.slice(at + quote.text.length)}`;
    from = at + 1;
  }
  return rest;
};

describe.each(VARIANTS)("every quoted number traces (%s)", (_name, make) => {
  const dataset = make();
  const files = buildCsvExportFiles(dataset, stamp);
  const printed = buildObservations(dataset);

  it("prints at least one observation", () => {
    expect(printed.length).toBeGreaterThan(0);
  });

  it("quotes every count and label exactly as its CSV cell holds it", () => {
    const mismatches = printed.flatMap((observation) =>
      observation.quotes.flatMap((quote) => {
        if (quote.kind === "figure") return [];
        const check = printedMatchesCsv(quote.text, quote.trace, files);
        return check.ok
          ? []
          : [`${observation.id}: "${quote.text}" vs csv "${check.csv}"`];
      }),
    );
    expect(mismatches).toEqual([]);
  });

  it("quotes every figure as its CSV cells recompute it", () => {
    for (const observation of printed) {
      for (const quote of observation.quotes) {
        if (quote.kind !== "figure") continue;
        const { figure } = quote;
        const sum = (traces: typeof figure.numerator.traces) =>
          traces.reduce((s, t) => s + Number(csvValueFor(files, t)), 0);
        const n = sum(figure.numerator.traces);
        const d = sum(figure.denominator.traces);
        expect(quote.text).toBe(
          figure.kind === "share" ? shareText(n, d) : ratioText(n, d),
        );
      }
    }
  });

  it("holds no digit outside a quote, but the definitions' day counts", () => {
    for (const observation of printed) {
      const rest = unquoted(observation).replace(LABEL_DIGITS, "");
      expect({ id: observation.id, rest }).toEqual({
        id: observation.id,
        rest: expect.not.stringMatching(/\d/),
      });
    }
  });

  it("names its population and keeps its qualifiers", () => {
    for (const observation of printed) {
      const staff = observation.population.staff;
      expect(observation.text).toContain(`staff ${staff}`);
      expect(observation.text).toContain("Current snapshot");
      for (const qualifier of observation.qualifiers) {
        expect(observation.text).toContain(qualifier);
      }
      for (const quote of observation.quotes) {
        if (quote.kind !== "figure") continue;
        for (const qualifier of quote.figure.qualifiers) {
          expect(observation.qualifiers).toContain(qualifier);
        }
      }
    }
  });

  it("makes no trend or causal claim", () => {
    const forbidden =
      /\b(because|due to|caus\w*|led to|lead\w* to|drove|driven by|result\w*|increas\w*|decreas\w*|grow\w*|grew|declin\w*|rose|fell|trend\w*|improv\w*|wors\w*|compared|than last|since|thanks to|so that|therefore)\b/i;
    for (const observation of printed) {
      expect(observation.text).not.toMatch(forbidden);
    }
  });
});

describe("qualifiers in the wording", () => {
  const results = byId(evaluateObservations(healthy()));

  it("marks conversations as surviving records", () => {
    expect(results.twoWayConversations.observation?.qualifiers).toEqual([
      "surviving records",
    ]);
    expect(results.twoWayConversations.observation?.text).toMatch(
      /surviving records\.$/,
    );
  });

  it("marks last seen as estimated", () => {
    expect(results.lastSeen.observation?.qualifiers).toEqual(["estimated"]);
    expect(results.lastSeen.observation?.text).toMatch(/estimated\.$/);
  });

  it("marks the city observation as staff included, and nothing else", () => {
    for (const id of OBSERVATION_IDS) {
      const observation = results[id].observation;
      if (!observation) continue;
      expect(observation.text.includes("staff included")).toBe(
        id === "strandedCity",
      );
    }
  });
});
