import { buildCsvExportFiles, exportStamp } from "../adminExportFiles";
import type { AdminReportDataset } from "../types";
import {
  FIXTURE_NOW,
  reportDatasetFixture,
} from "../../testing/reportDatasetFixture";
import { csvValueFor } from "../../testing/reportCsvTrace";
import {
  countOf,
  derive,
  type DerivedFigure,
  derivedFigures,
  populationLabel,
  type Quantity,
  ratioIsExact,
  ratioText,
  shareText,
  SNAPSHOT_CITY_SUPPLY,
  SNAPSHOT_CONVERSATIONS,
  SNAPSHOT_USERS,
} from "./derived";

/**
 * The report's derived figures (SCRUM-838): exact rounding, the four
 * suppression cases, population checks, preserved qualifiers, and every
 * figure recomputed from the CSV cells it traces to.
 */

const stamp = exportStamp(FIXTURE_NOW);

/** A deep copy, so a variant never edits the fixture another test reads. */
const copy = (dataset: AdminReportDataset): AdminReportDataset =>
  JSON.parse(JSON.stringify(dataset));

/**
 * The fixture with a well-formed last-seen split: its own carries 150 users
 * beyond the session lifetime, which suppresses the last-seen figures.
 */
const healthy = () => {
  const dataset = copy(reportDatasetFixture({ days: 30 }));
  dataset.campaign.current.lastSeen.beyondMaxAge = 0;
  dataset.campaign.current.lastSeen.noSession += 150;
  return dataset;
};

const quantity = (
  value: number | null,
  population = SNAPSHOT_USERS,
  qualifiers: Quantity["qualifiers"] = [],
): Quantity => ({
  value,
  traces: [{ stem: "campaign_current_state", column: "counted_users", row: 0 }],
  population,
  qualifiers,
});

describe("shareText", () => {
  it.each([
    [0, 5, "0%"],
    [5, 5, "100%"],
    [1, 3, "33.3%"],
    [2, 3, "66.7%"],
    [1, 8, "12.5%"],
    [29, 200, "14.5%"],
    // Exactly half a tenth rounds up.
    [1, 16, "6.3%"],
    [1, 2000, "0.1%"],
    [1998, 2000, "99.9%"],
    // 84.995% is 85.0%, decided in integers.
    [3410, 4012, "85.0%"],
  ])("%i of %i is %s", (numerator, denominator, text) => {
    expect(shareText(numerator, denominator)).toBe(text);
  });

  it("never rounds a nonzero share to 0% or a partial one to 100%", () => {
    expect(shareText(1, 2001)).toBe("under 0.1%");
    expect(shareText(1, 1_000_000)).toBe("under 0.1%");
    expect(shareText(1999, 2000)).toBe("over 99.9%");
    expect(shareText(999_999, 1_000_000)).toBe("over 99.9%");
  });

  it("has no text for a zero denominator or an impossible share", () => {
    expect(shareText(0, 0)).toBeNull();
    expect(shareText(3, 2)).toBeNull();
    expect(shareText(-1, 2)).toBeNull();
  });
});

describe("ratioText", () => {
  it.each([
    [0, 3, "0"],
    [480, 288, "1.7"],
    [3, 2, "1.5"],
    [1, 20, "0.1"],
    [12_345, 1, "12,345.0"],
  ])("%i over %i is %s", (numerator, denominator, text) => {
    expect(ratioText(numerator, denominator)).toBe(text);
  });

  it("never rounds a nonzero ratio to 0", () => {
    expect(ratioText(1, 30)).toBe("under 0.1");
  });

  it("has no text over zero", () => {
    expect(ratioText(4, 0)).toBeNull();
  });

  it("knows when one decimal is exact", () => {
    expect(ratioIsExact(3, 2)).toBe(true);
    expect(ratioIsExact(480, 288)).toBe(false);
    expect(ratioIsExact(1, 0)).toBe(false);
  });
});

describe("countOf", () => {
  it("accepts whole, non-negative numbers only", () => {
    expect(countOf(0)).toBe(0);
    expect(countOf(12)).toBe(12);
    for (const bad of [undefined, null, -1, 1.5, NaN, Infinity, "3"]) {
      expect(countOf(bad)).toBeNull();
    }
  });
});

describe("derive", () => {
  it("divides two quantities of one population", () => {
    const figure = derive("x", "share", quantity(1), quantity(4));
    expect(figure).toMatchObject({
      value: 0.25,
      text: "25.0%",
      suppressed: null,
      population: SNAPSHOT_USERS,
    });
  });

  it("suppresses a zero denominator", () => {
    expect(derive("x", "share", quantity(0), quantity(0))).toMatchObject({
      value: null,
      text: null,
      suppressed: "zero-denominator",
    });
    expect(derive("x", "ratio", quantity(5), quantity(0)).suppressed).toBe(
      "zero-denominator",
    );
  });

  it("suppresses missing data", () => {
    expect(derive("x", "share", quantity(null), quantity(4)).suppressed).toBe(
      "missing-data",
    );
    expect(derive("x", "share", quantity(1), quantity(null)).suppressed).toBe(
      "missing-data",
    );
    expect(
      derive("x", "share", quantity(1), quantity(4), [
        { holds: null, reason: "unknown" },
      ]).suppressed,
    ).toBe("missing-data");
  });

  it("suppresses a staff-included count over a staff-excluded total", () => {
    const figure = derive(
      "x",
      "share",
      quantity(8, SNAPSHOT_CITY_SUPPLY),
      quantity(4012, SNAPSHOT_USERS),
    );
    expect(figure).toMatchObject({
      suppressed: "mixed-population",
      population: null,
      text: null,
    });
  });

  it("suppresses conversations over users", () => {
    expect(
      derive(
        "x",
        "ratio",
        quantity(3228, SNAPSHOT_CONVERSATIONS),
        quantity(4012, SNAPSHOT_USERS),
      ).suppressed,
    ).toBe("mixed-population");
  });

  it("suppresses a part larger than its whole, and a failed check", () => {
    expect(derive("x", "share", quantity(5), quantity(4)).suppressed).toBe(
      "inconsistent-data",
    );
    // A ratio may exceed one.
    expect(derive("x", "ratio", quantity(5), quantity(4)).text).toBe("1.3");
    const failed = derive("x", "share", quantity(1), quantity(4), [
      { holds: true, reason: "fine" },
      { holds: false, reason: "contradiction" },
    ]);
    expect(failed).toMatchObject({
      suppressed: "inconsistent-data",
      reason: "contradiction",
    });
  });

  it("decides missing data before a mixed population or a zero", () => {
    expect(
      derive("x", "share", quantity(null, SNAPSHOT_CITY_SUPPLY), quantity(0))
        .suppressed,
    ).toBe("missing-data");
    expect(
      derive("x", "share", quantity(0, SNAPSHOT_CITY_SUPPLY), quantity(0))
        .suppressed,
    ).toBe("mixed-population");
  });

  it("keeps every qualifier of either side, in a fixed order", () => {
    const figure = derive(
      "x",
      "share",
      quantity(1, SNAPSHOT_USERS, ["estimated"]),
      quantity(4, SNAPSHOT_USERS, ["surviving records"]),
    );
    expect(figure.qualifiers).toEqual(["surviving records", "estimated"]);
  });
});

describe("populationLabel", () => {
  it("uses the reader-facing labels", () => {
    expect(populationLabel(SNAPSHOT_USERS, [])).toBe(
      "Current snapshot, staff excluded",
    );
    expect(populationLabel(SNAPSHOT_CITY_SUPPLY, [])).toBe(
      "Current snapshot, staff included",
    );
    expect(
      populationLabel(SNAPSHOT_CONVERSATIONS, [
        "estimated",
        "surviving records",
      ]),
    ).toBe("Current snapshot, staff excluded, surviving records, estimated");
  });
});

/** The CSV cells a quantity names, summed, as the spreadsheet would. */
const fromCsv = (
  quantity: Quantity,
  files: ReturnType<typeof buildCsvExportFiles>,
) =>
  quantity.traces.reduce(
    (sum, trace) => sum + Number(csvValueFor(files, trace)),
    0,
  );

const recomputed = (
  figure: DerivedFigure,
  files: ReturnType<typeof buildCsvExportFiles>,
) => {
  const n = fromCsv(figure.numerator, files);
  const d = fromCsv(figure.denominator, files);
  return figure.kind === "share" ? shareText(n, d) : ratioText(n, d);
};

describe("derivedFigures", () => {
  it("states each figure for a populated dataset", () => {
    const figures = derivedFigures(healthy());
    expect(
      Object.fromEntries(
        Object.entries(figures).map(([id, figure]) => [id, figure.text]),
      ),
    ).toEqual({
      onboardingShare: "85.0%",
      ridersPerLiveDriver: "1.7",
      twoWayConversationShare: "28.3%",
      seenWithin7DaysShare: "15.0%",
      seenWithin30DaysShare: "33.6%",
    });
  });

  it("recomputes every figure from the CSV cells it traces to", () => {
    const dataset = healthy();
    const files = buildCsvExportFiles(dataset, stamp);
    for (const figure of Object.values(derivedFigures(dataset))) {
      expect(figure.suppressed).toBeNull();
      expect(fromCsv(figure.numerator, files)).toBe(figure.numerator.value);
      expect(fromCsv(figure.denominator, files)).toBe(figure.denominator.value);
      expect(recomputed(figure, files)).toBe(figure.text);
    }
  });

  it("declares one population per figure, and keeps the qualifiers", () => {
    const figures = derivedFigures(healthy());
    for (const figure of Object.values(figures)) {
      expect(figure.population?.staff).toBe("excluded");
      expect(figure.population?.timeframe).toBe("current snapshot");
    }
    expect(figures.twoWayConversationShare.population?.unit).toBe(
      "conversations",
    );
    expect(figures.twoWayConversationShare.qualifiers).toEqual([
      "surviving records",
    ]);
    expect(figures.seenWithin7DaysShare.qualifiers).toEqual(["estimated"]);
    expect(figures.seenWithin30DaysShare.qualifiers).toEqual(["estimated"]);
    expect(figures.onboardingShare.qualifiers).toEqual([]);
    expect(figures.ridersPerLiveDriver.qualifiers).toEqual([]);
  });

  it("names the last-seen buckets each share sums", () => {
    const figures = derivedFigures(healthy());
    expect(
      figures.seenWithin7DaysShare.numerator.traces.map((t) => t.column),
    ).toEqual(["last_seen_under_1_day", "last_seen_1_to_7_days"]);
    expect(
      figures.seenWithin30DaysShare.numerator.traces.map((t) => t.column),
    ).toEqual([
      "last_seen_under_1_day",
      "last_seen_1_to_7_days",
      "last_seen_7_to_14_days",
      "last_seen_14_to_30_days",
    ]);
  });

  it("suppresses every figure for an empty database, as a zero denominator", () => {
    const figures = derivedFigures(
      reportDatasetFixture({ days: 30, empty: true }),
    );
    for (const figure of Object.values(figures)) {
      expect(figure.suppressed).toBe("zero-denominator");
      expect(figure.text).toBeNull();
    }
  });

  it("suppresses last seen while users sit beyond the session lifetime", () => {
    const figures = derivedFigures(reportDatasetFixture({ days: 30 }));
    expect(figures.seenWithin7DaysShare.suppressed).toBe("inconsistent-data");
    expect(figures.seenWithin30DaysShare.suppressed).toBe("inconsistent-data");
    expect(figures.onboardingShare.suppressed).toBeNull();
  });

  it("suppresses last seen when the buckets do not sum to counted users", () => {
    const dataset = healthy();
    dataset.campaign.current.lastSeen.noSession -= 1;
    const figures = derivedFigures(dataset);
    expect(figures.seenWithin7DaysShare).toMatchObject({
      suppressed: "inconsistent-data",
      reason: "The last-seen buckets do not sum to counted users.",
    });
  });

  it("suppresses a figure whose input is missing", () => {
    const dataset = healthy() as unknown as {
      campaign: { current: Record<string, unknown> };
    };
    delete dataset.campaign.current.onboardedUsers;
    delete dataset.campaign.current.lastSeen;
    const figures = derivedFigures(dataset as unknown as AdminReportDataset);
    expect(figures.onboardingShare.suppressed).toBe("missing-data");
    expect(figures.seenWithin7DaysShare.suppressed).toBe("missing-data");
    expect(figures.ridersPerLiveDriver.suppressed).toBeNull();
  });

  it("suppresses a share whose part exceeds its whole", () => {
    const dataset = healthy();
    dataset.campaign.current.conversations.twoWay =
      dataset.campaign.current.conversations.withMessages + 1;
    expect(derivedFigures(dataset).twoWayConversationShare.suppressed).toBe(
      "inconsistent-data",
    );
  });

  it("suppresses riders per driver with no live driver", () => {
    const dataset = healthy();
    dataset.campaign.current.liveSearch.DRIVER = 0;
    expect(derivedFigures(dataset).ridersPerLiveDriver.suppressed).toBe(
      "zero-denominator",
    );
  });
});
