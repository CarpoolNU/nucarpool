import {
  buildReportModel,
  DAILY_MAX_DAYS,
  definitionFor,
  DEFINITIONS_TABLE_COLUMNS,
  granularityFor,
  INCOMPLETE_MARK,
  kindLabel,
  printedValues,
  REQUEST_STATUS_CAPTION,
  REQUEST_STATUS_RATE_HEADER,
  REQUEST_STATUS_TITLE,
  type Block,
  type ReportModel,
} from "./adminReportModel";
import {
  buildCsvExportFiles,
  exportStamp,
  type CsvFile,
} from "./adminExportFiles";
import {
  METRIC_DEFINITIONS,
  METRIC_KINDS,
  type MetricKind,
} from "./analyticsMetricDefinitions";
import {
  FIXTURE_NOW,
  reportDatasetFixture,
} from "../testing/reportDatasetFixture";
import {
  csvColumn,
  parseCsv,
  printedMatchesCsv,
} from "../testing/reportCsvTrace";

/**
 * The admin PDF report's content, without rendering it (SCRUM-832).
 *
 * Everything the report says is decided by `buildReportModel`; the renderer
 * only lays it out. So this is where the report's promises are pinned: every
 * number traces to the CSV cell of the same export and equals it, every badge
 * is the kind `METRIC_DEFINITIONS` gives, history is kept apart from
 * snapshots, the growth detail switches from daily to weekly after 30 days,
 * and the request statistics are never presented as a conversion rate.
 */

const stamp = exportStamp(FIXTURE_NOW);

const build = (
  days: number,
  options: { empty?: boolean; cities?: number } = {},
) => {
  const dataset = reportDatasetFixture({ days, ...options });
  return {
    dataset,
    model: buildReportModel(dataset),
    files: buildCsvExportFiles(dataset, stamp),
  };
};

/** Every string the model will print, for wording checks. */
const allText = (model: ReportModel): string[] => {
  const blockText = (block: Block): string[] => {
    switch (block.type) {
      case "heading":
        return [block.text, ...(block.badges ?? []).map((b) => b.label)];
      case "paragraph":
      case "empty":
        return [block.text];
      case "kpis":
        return block.items.flatMap((item) => [
          item.label,
          item.value.text,
          item.badge.label,
        ]);
      case "chart":
        return block.caption;
      case "table":
        return [
          ...block.table.head.flat().map((cell) => cell.text),
          ...block.table.rows.flat().map((cell) => cell.text),
          ...(block.caption ?? []),
        ];
      case "funnel":
        return block.bars.flatMap((bar) => [bar.label, bar.count.text]);
    }
  };
  return [
    model.cover.title,
    ...model.cover.howToRead,
    ...model.cover.facts.flatMap((fact) => [fact.label, fact.value]),
    ...model.sections.flatMap((section) => [
      section.title,
      section.lede,
      ...section.blocks.flatMap(blockText),
    ]),
  ];
};

describe("every number the report prints equals its CSV cell", () => {
  it.each([
    ["a 30-day range (daily)", 30],
    ["a 31-day range (weekly)", 31],
    ["the maximum 366-day range", 366],
  ])("%s", (_label, days) => {
    const { model, files } = build(days, { cities: 40 });
    const values = printedValues(model);
    expect(values.length).toBeGreaterThan(100);

    const mismatches = values
      .filter(({ cell }) => cell.trace)
      .map(({ cell }) => ({
        printed: cell.text,
        trace: cell.trace!,
        ...printedMatchesCsv(cell.text, cell.trace!, files),
      }))
      .filter((result) => !result.ok);
    expect(mismatches).toEqual([]);
  });

  it("traces every printed cell that holds a digit", () => {
    const { model } = build(45);
    // The definitions appendix is prose quoted from METRIC_DEFINITIONS, and
    // is compared with metric_definitions.csv as text below.
    const untraced = printedValues(model)
      .filter(({ section }) => section !== "definitions")
      .filter(({ cell }) => /\d/.test(cell.text) && !cell.trace)
      .map(({ section, cell }) => `${section}: ${cell.text}`);
    // Only labels may hold digits untraced: period dates, city names, and
    // the cover's range, generation time and growth-detail note.
    expect(untraced.length).toBeGreaterThan(0);
    for (const entry of untraced) {
      expect(entry).toMatch(
        /^(growth: [A-Z][a-z]{2} \d{1,2}, \d{4}( †)?|current: Town \d{3}|current: (Under 1 day|\d{1,2} to \d{1,2} days)|cover: [A-Z][a-z]{2} \d{1,2}, \d{4}.*|cover: Per (day|week) \(ranges .*\))$/,
      );
    }
  });

  it("prints every measured column of every file it draws from, and names what it leaves out", () => {
    const { model, dataset } = build(45);
    const traced = new Set(
      printedValues(model)
        .filter(({ cell }) => cell.trace)
        .map(({ cell }) => `${cell.trace!.stem}.${cell.trace!.column}`),
    );

    // CSV data the PDF deliberately does not print. Adding to this list is a
    // decision; a column silently missing from the report is a failure.
    const otherGranularity =
      granularityFor(dataset) === "daily"
        ? "campaign_weekly_series"
        : "campaign_daily_series";
    const NOT_PRINTED_FILES = new Set([otherGranularity, "line_chart"]);
    // Metadata the cover shows as dates rather than as numbers.
    const NOT_PRINTED_COLUMNS = new Set([
      "campaign_current_state.captured_at_utc",
      "campaign_current_state.collection_date_et",
    ]);

    const missing = METRIC_DEFINITIONS.filter(
      (row) =>
        !NOT_PRINTED_FILES.has(row.file) &&
        row.kind !== "label" &&
        !NOT_PRINTED_COLUMNS.has(`${row.file}.${row.column}`) &&
        !(row.kind === "metadata" && row.file !== "campaign_current_state") &&
        !traced.has(`${row.file}.${row.column}`),
    ).map((row) => `${row.file}.${row.column}`);

    // The range totals sum the daily file even when the growth detail is
    // weekly, so the daily per-day columns are still traced then.
    expect(missing).toEqual([]);
  });

  it("matches the definitions table to metric_definitions.csv row for row", () => {
    const { model, files } = build(10);
    const table = model.sections
      .find((section) => section.id === "definitions")!
      .blocks.flatMap((block) =>
        block.type === "table" && block.table.id === "definitions-table"
          ? [block.table]
          : [],
      )[0];
    const csv = files.find((file) => file.stem === "metric_definitions")!;
    const [header, ...rows] = parseCsv(csv.contents);

    expect(table.rows).toHaveLength(rows.length);
    table.rows.forEach((printed, rowIndex) => {
      DEFINITIONS_TABLE_COLUMNS.forEach(([, csvHeader], columnIndex) => {
        expect(printed[columnIndex].text).toBe(
          rows[rowIndex][header.indexOf(csvHeader)],
        );
      });
    });
  });
});

describe("badges and placement come from METRIC_DEFINITIONS", () => {
  it("gives every KPI the kind its own column is defined with", () => {
    const { model } = build(45);
    const kpis = model.sections.flatMap((section) =>
      section.blocks.flatMap((block) =>
        block.type === "kpis" ? block.items : [],
      ),
    );
    expect(kpis.length).toBeGreaterThan(20);
    for (const kpi of kpis) {
      const trace = kpi.value.trace!;
      expect(kpi.badge.kind).toBe(definitionFor(trace.stem, trace.column).kind);
    }
  });

  it("gives every heading badge a kind that its own values carry", () => {
    const { model } = build(45);
    for (const section of model.sections) {
      section.blocks.forEach((block, index) => {
        if (block.type !== "heading" || !block.badges) return;
        // The values under the heading, up to the next heading; a heading
        // over a chart alone describes the table that follows the chart.
        const headingsAfter = section.blocks
          .map((candidate, at) => (candidate.type === "heading" ? at : -1))
          .filter((at) => at > index);
        const kindsBetween = (end: number | undefined) =>
          new Set<MetricKind>(
            printedValues({
              ...model,
              cover: { ...model.cover, facts: [] },
              sections: [
                { ...section, blocks: section.blocks.slice(index + 1, end) },
              ],
            })
              .filter(({ cell }) => cell.trace)
              .map(
                ({ cell }) =>
                  definitionFor(cell.trace!.stem, cell.trace!.column).kind,
              ),
          );
        let kinds = kindsBetween(headingsAfter[0]);
        if (kinds.size === 0) kinds = kindsBetween(headingsAfter[1]);
        for (const badge of block.badges) {
          expect(kinds).toContain(badge.kind);
        }
      });
    }
  });

  it("labels a kind with the words METRIC_KINDS opens with, never a local name", () => {
    expect(kindLabel("historical_series")).toBe("Historical series");
    expect(kindLabel("surviving_record_count")).toBe("Surviving-record count");
    expect(kindLabel("current_state_snapshot")).toBe("Current-state snapshot");
    expect(kindLabel("estimated")).toBe("Estimated");
    for (const kind of Object.keys(METRIC_KINDS) as MetricKind[]) {
      expect(METRIC_KINDS[kind].startsWith(`${kindLabel(kind)}:`)).toBe(true);
    }
  });

  it("keeps everything the date range changes out of the current-state section", () => {
    const { model } = build(45);
    const placed = printedValues(model).filter(({ cell }) => cell.trace);
    for (const { section, cell } of placed) {
      const { affectedByDateRange } = definitionFor(
        cell.trace!.stem,
        cell.trace!.column,
      );
      if (section === "current") {
        expect(affectedByDateRange).toBe(false);
      }
      if (affectedByDateRange) {
        expect(["summary", "growth"]).toContain(section);
      }
    }
  });

  it("badges the last-seen buckets Estimated and the no-session row a snapshot", () => {
    const { model } = build(45);
    const table = model.sections
      .flatMap((section) => section.blocks)
      .flatMap((block) =>
        block.type === "table" && block.table.id === "last-seen-table"
          ? [block.table]
          : [],
      )[0];
    const kinds = table.rows.map((row) => row[2].text);
    expect(kinds.slice(0, 6)).toEqual(Array(6).fill("Estimated"));
    expect(kinds[6]).toBe("Current-state snapshot");
  });
});

describe("daily or weekly growth detail", () => {
  const growthTable = (model: ReportModel) =>
    model.sections
      .find((section) => section.id === "growth")!
      .blocks.flatMap((block) =>
        block.type === "table" ? [block.table] : [],
      )[0];

  it(`is daily at exactly ${DAILY_MAX_DAYS} days`, () => {
    const { model } = build(DAILY_MAX_DAYS);
    expect(model.granularity).toBe("daily");
    expect(growthTable(model).rows).toHaveLength(DAILY_MAX_DAYS);
    expect(growthTable(model).head[1][0].text).toBe("Day");
  });

  it(`is weekly at ${DAILY_MAX_DAYS + 1} days`, () => {
    const { model, dataset } = build(DAILY_MAX_DAYS + 1);
    expect(model.granularity).toBe("weekly");
    expect(growthTable(model).rows).toHaveLength(
      dataset.campaign.series.weekly.length,
    );
    expect(growthTable(model).head[1][0].text).toBe("Week of");
  });

  it("marks incomplete periods in the table and the chart, and only those", () => {
    const { model, dataset } = build(31);
    const table = growthTable(model);
    const chart = model.sections
      .find((section) => section.id === "growth")!
      .blocks.flatMap((block) =>
        block.type === "chart" ? [block.chart] : [],
      )[0];

    dataset.campaign.series.weekly.forEach((week, index) => {
      expect(table.rows[index][0].text.endsWith(INCOMPLETE_MARK)).toBe(
        !week.complete,
      );
      expect(chart.incomplete![index]).toBe(!week.complete);
    });
    // A 31-day range ending on a Tuesday cuts its first and last weeks.
    expect(chart.incomplete!.filter(Boolean).length).toBeGreaterThanOrEqual(2);
  });

  it("charts the dashboard's own series, including messages", () => {
    const { model } = build(45);
    const chart = model.sections
      .find((section) => section.id === "growth")!
      .blocks.flatMap((block) =>
        block.type === "chart" ? [block.chart] : [],
      )[0];
    const labels = chart.config.data.datasets.map((set) => set.label);
    expect(labels).toEqual([
      "Users signed up",
      "Profiles created",
      "Requests sent",
      "Carpools formed",
      "Messages sent",
    ]);
  });
});

describe("request status is a snapshot, never a conversion rate", () => {
  it("is titled and headed as a current-state snapshot", () => {
    const text = allText(build(45).model);
    expect(text).toContain(REQUEST_STATUS_TITLE);
    expect(text).toContain(REQUEST_STATUS_RATE_HEADER);
    expect(text).toContain(REQUEST_STATUS_CAPTION);
  });

  it('says "conversion" only to deny it', () => {
    const text = allText(build(45).model).join("\n");
    const mentions = text.match(/[^.\n]*conversion[^.\n]*/gi) ?? [];
    expect(mentions).toEqual([
      " Declined or withdrawn requests and dissolved groups are removed, so this is not a conversion rate over time",
    ]);
  });

  it("calls it request status outside the definitions, not a funnel", () => {
    // The appendix names the CSV `request_funnel` and quotes its definition,
    // and the empty state is the dashboard's own sentence; nothing else may.
    const { model } = build(45);
    const text = allText({
      ...model,
      sections: model.sections.filter(
        (section) => section.id !== "definitions",
      ),
    }).join("\n");
    expect(text).not.toMatch(/funnel(?! to show)/i);
  });
});

describe("an empty database", () => {
  it("still builds every section, each saying it has nothing to show", () => {
    const { model } = build(1, { empty: true });
    expect(model.sections.map((section) => section.id)).toEqual([
      "summary",
      "growth",
      "current",
      "definitions",
    ]);
    const empties = model.sections
      .flatMap((section) => section.blocks)
      .flatMap((block) => (block.type === "empty" ? [block.text] : []));
    expect(empties).toEqual([
      "No requests have been sent yet, so there is no funnel to show.",
      "No active drivers or riders yet, so there is nothing to show by day of the week.",
      "No active drivers or riders yet, so there is no supply by city to show.",
    ]);
    expect(model.granularity).toBe("daily");
  });

  it("prints zeros that still equal the CSVs", () => {
    const { model, files } = build(1, { empty: true });
    for (const { cell } of printedValues(model)) {
      if (cell.trace) {
        expect(printedMatchesCsv(cell.text, cell.trace, files).ok).toBe(true);
      }
    }
  });
});

describe("the cover", () => {
  it("states the range and the generation time, in Boston with UTC", () => {
    const { model } = build(30);
    expect(model.cover.rangeLabel).toBe("Nov 9, 2026 – Dec 8, 2026");
    expect(model.cover.generatedLabel).toBe(
      "Dec 8, 2026, 12:00:00 PM EST (2026-12-08 17:00:00 UTC)",
    );
  });

  it("draws the staff count from the same snapshot as the CSV", () => {
    const { model, files } = build(30);
    const staff = model.cover.facts.find((fact) =>
      fact.label.startsWith("Staff accounts excluded"),
    )!;
    expect(staff.value).toBe(
      csvColumn(
        files as CsvFile[],
        "campaign_current_state",
        "staff_excluded",
      )[0],
    );
  });
});
