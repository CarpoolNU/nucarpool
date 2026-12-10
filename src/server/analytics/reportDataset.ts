import type { PrismaClient } from "@prisma/client";
import { readInOneTransaction, type Resolved } from "./aggregates";
import {
  assembleCampaignExport,
  type CampaignExport,
  campaignExportQueries,
  campaignPlan,
  type CampaignRange,
} from "./campaign";
import {
  assembleDashboardSeries,
  assembleDashboardStats,
  type DashboardSeries,
  type DashboardStats,
  dashboardSeriesQueries,
  dashboardStatsQueries,
} from "./dashboardLegacy";
import { zoneMidnight } from "./easternCalendar";

/**
 * Everything one admin export holds, read once (SCRUM-832).
 *
 * The PDF report and every CSV in an export are built from this one object,
 * so a number printed in the PDF cannot differ from the CSV cell for it. All
 * of it is read in **one** `readInOneTransaction`: the campaign series and
 * current state on the shared definitions, and the dashboard's legacy
 * snapshot and growth series beside them. Under InnoDB's REPEATABLE READ that
 * is one snapshot; `aggregates.ts` says what "where supported" means.
 *
 * The dashboard itself still reads `getDashboardStats` outside a transaction,
 * so what it shows is not guaranteed one snapshot. Only the export is.
 *
 * Aggregates only, as every part it is built from: counts, Boston dates, a
 * version, city labels and one ISO timestamp. Read-only by construction;
 * `readOnlySourceRules.ts` lists this file.
 */
export type ReportDataset = {
  /** When the reads began, ISO UTC. Every number below is as of then. */
  collectedAt: string;
  campaign: CampaignExport;
  legacyStats: DashboardStats;
  /**
   * The legacy growth series over the same range, or `null` when the caller
   * asked for none: with an empty database the dashboard has no slider, and
   * the legacy `line_chart` CSV has always been its header row alone then.
   */
  legacySeries: DashboardSeries | null;
};

/**
 * The legacy window for a campaign range: Boston midnight of each end, which
 * is what the dashboard passed to `getDashboardSeries` for the same range.
 */
export const legacyWindowFor = (range: CampaignRange) => ({
  start: zoneMidnight(range.startDate),
  end: zoneMidnight(range.endDate),
});

export const collectReportDataset = async (
  prisma: PrismaClient,
  range: CampaignRange,
  withLegacySeries: boolean,
  now: Date,
): Promise<ReportDataset> => {
  const plan = campaignPlan(range, now);
  const window = legacyWindowFor(range);
  const campaignGroups = campaignExportQueries(prisma, plan, now);

  // With no legacy series wanted, the group is empty rather than absent, so
  // the result keeps one type. Either way it is one batched transaction.
  const read = await readInOneTransaction(prisma, {
    ...campaignGroups,
    legacyStats: dashboardStatsQueries(prisma),
    legacySeries: withLegacySeries
      ? dashboardSeriesQueries(prisma, window)
      : {},
  });

  // The conditional above widens the group's type to a union TypeScript
  // cannot narrow back; `withLegacySeries` is what decided which it is.
  const legacySeriesRows = read.legacySeries as Resolved<
    ReturnType<typeof dashboardSeriesQueries>
  >;

  return {
    collectedAt: now.toISOString(),
    campaign: assembleCampaignExport(read, plan, range, now),
    legacyStats: assembleDashboardStats(read.legacyStats),
    legacySeries: withLegacySeries
      ? assembleDashboardSeries(legacySeriesRows, window)
      : null,
  };
};
