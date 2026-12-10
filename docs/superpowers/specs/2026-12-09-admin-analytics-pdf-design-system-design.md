# Admin analytics PDF: design system (SCRUM-837)

Phase 1 of SCRUM-836. Written 2026-12-09 against `origin/main` at `1ba15a4`.
Status: **for visual approval**. Phases 2–4 build on it once the direction is
approved.

## Intent

The admin Data tab's PDF (SCRUM-832) is complete but reads as a database
audit: a metadata cover, one section per page, one chart carrying five
series of very different sizes, raster charts, solid red table headers and a
badge on every number. University administrators, marketing and stakeholders
need a report they can read in two pages; engineers still need every number
and definition.

This phase builds the visual system and proves it on six sample pages, so
the direction can be approved before every report section is written. It
changes nothing a user can reach.

## Goals

- A small set of design tokens that every page draws from.
- Page primitives: running header and footer, page numbers, content-driven
  pagination, section openings, figures with notes, tables that repeat their
  header across pages, landscape appendix pages.
- Native vector charts drawn with jsPDF, the library already in use: lines,
  columns (single and paired), grouped horizontal bars, proportion bars,
  small multiples, legends, empty states.
- Six sample pages, built from the existing sanitised fixture, rendered and
  inspected for every reporting range the report must handle.
- A baseline measurement of the current exporter, and the same measurement
  for the new primitives.

## Non-goals

- The Executive report (SCRUM-839) and the Detailed report (SCRUM-840). The
  samples are design validation, not those reports.
- Deterministic observations (SCRUM-838). The sample page carries three
  placeholders, each guarded against a zero denominator.
- Any change to the export UI, the dataset read, a query, a CSV, a metric
  definition or the existing PDF. The existing exporter is untouched and
  still what the Data tab downloads.

## Anti-goals

- A generic document framework. The flow knows blocks, rows of blocks and
  tables, which is all the report needs.
- A dashboard printed on paper: cards, coloured badges, filled headers,
  heavy chart chrome.
- Any figure that mixes populations, or a label that implies one population
  is another.
- A new dependency. jsPDF and jspdf-autotable are already pinned in
  `package.json`.

## Visual direction

An institutional research publication: type and rules do the work, ink and
greys carry the data, red is used where it means something.

- **Type.** Montserrat for headings and headline figures, Lato for text and
  tables: the two faces the NUCarpool app already ships and SCRUM-832
  already embeds. Nothing below 6.5pt; body 8.5pt; table body 7.5pt; one
  19pt title on the first page only; section titles 12.5pt.
- **Colour.** Ink `#1A1A1A`, secondary text `#595959`, tertiary `#757575`,
  rules `#BEBEBE`, hairlines `#E2E2E2`, white paper. Northeastern red
  `#C8102E` (the app's `northeastern-red`) marks section openings, the
  observations rule and anything flagged ("No driver"). It is never a chart's
  default fill or a table header's background.
- **Series.** Drivers near-black, riders mid-grey: told apart by lightness
  (a gap of more than 30 L*), so a greyscale print or a colour-blind reader
  loses nothing, and every two-series figure also has a legend. A ranked
  split (last seen) uses a six-step grey ramp, dark to light.
- **Separation without boxes.** Hairlines between headline figures and
  table rows, an ink rule under a header, white space between sections. No
  rounded cards, no fills behind text, no gradients, no drop effects.
- **Three kinds of content, visibly apart.** Measurements in ink.
  Observations beside a short red rule, under their own kicker. Method and
  caveats in small grey notes directly under what they qualify.

## Population labels

Readers see reader-facing labels, never the definition-set names:

| Label                     | Means                                                      |
| ------------------------- | ---------------------------------------------------------- |
| Staff excluded / included | Whether ADMIN and MANAGER accounts are counted             |
| Selected reporting period | Created during the chosen dates                            |
| Current snapshot          | True when the report was generated; not affected by dates  |
| Search enabled            | The user's search is switched on, whatever the co-op dates |
| Live search               | Switched on, and the co-op dates include today             |
| Estimated                 | Inferred (last seen, from session expiry)                  |
| Surviving records         | Rows that still exist; can read lower later                |

"Shared" and "legacy" appear only in the data-dictionary appendix, beside the
column they describe. Every figure's subtitle names its population, and the
first page puts selected-period and current-snapshot figures in separate,
labelled rows.

Two populations sit close together and are kept apart on the marketplace
page: the weekday chart counts **search enabled, staff included, any co-op
dates** (`days_by_weekday`), and the city chart counts **live search, staff
included** (`supply_by_city`). The live-search headline figures are **staff
excluded**. The city totals can therefore exceed the headline figures by the
number of staff with a live search; the city note says so.

## Architecture

All in `src/utils/adminReport/`. Until SCRUM-839 none of it was reachable
from the app. Now `executive.ts` and `detailed.ts` are, through
`adminReportBuild.ts` and the Data tab's "Executive report", "Detailed
analytics report" and "Complete data package" buttons; `samples.ts` is not.
Since SCRUM-840 these are the only PDF renderer: SCRUM-832's
`adminReportPdf.ts`, its Chart.js rasteriser and its model are gone.

| File              | Holds                                                                                     |
| ----------------- | ----------------------------------------------------------------------------------------- |
| `tokens.ts`       | Page geometry, type scale, colours, series, ramp, strokes, chart and table geometry       |
| `document.ts`     | The jsPDF wrapper: fonts, text and shapes in token terms, the draw log, the final pass    |
| `flow.ts`         | Content-driven pagination: `Block`, `place`, `placeTogether`, `row`, `stack`              |
| `scale.ts`        | Linear and band scales, round ticks, adaptive date ticks                                  |
| `charts.ts`       | Column, line, grouped-bar and proportion charts; legend; small-multiple grid; empty state |
| `blocks.ts`       | Masthead, section heading, figure, headline-figure row, observations, notes               |
| `table.ts`        | Paginated tables over jspdf-autotable, and a compact single-block table                   |
| `format.ts`       | Integer, percent and ratio (null on a zero denominator), date and range wording           |
| `samples.ts`      | The six design-validation pages                                                           |
| `derived.ts`      | Derived figures (SCRUM-838): shares and ratios with population checks and suppression     |
| `observations.ts` | Observation rules (SCRUM-838): traced, suppressible sentences from the snapshot           |
| `series.ts`       | Reading the dataset (SCRUM-839): periods, CSV traces, the drivers/riders pair, caveats    |
| `executive.ts`    | The Executive report (SCRUM-839): a one-page summary, five short sections, methodology    |
| `detailed.ts`     | The Detailed report (SCRUM-840): every table SCRUM-832 printed, methodology, dictionary   |
| `trace.ts`        | `Trace`: the CSV cell a printed number equals                                             |

**A block** says how tall it is at a width and draws itself at a position.
The flow places blocks top to bottom and starts a page only when the next one
does not fit, so sections share pages. A block is never split: a chart, a row
of figures or a note is drawn whole. Only tables split, with their header
repeated and their title marked "(continued)".

**The draw log** records every box drawn: page, rectangle, kind, role, text,
CSV trace, and for a chart mark the series, index, value and baseline it
encodes. Tests read geometry from it with no PDF parser and no canvas.

**Charts are vector.** Everything is a PDF path or text in the embedded
fonts; the logo is the only image. Conventions every chart shares:

- Bars and columns grow from a zero baseline; line charts of running totals
  do not start at zero, and their axis says where they start.
- Missing is not zero: `null` draws nothing and is logged as missing.
- Incomplete periods are hollow (columns) or shaded (lines), with a legend
  entry. A single period is not shaded; its hollow end marker says enough.
- One axis per chart. Series of different magnitudes are small multiples,
  each on its own scale; carpools are never drawn against messages.
- Date labels adapt to the range: every period, every second, Mondays,
  fortnights, then month starts stepping by one, two, three or six months,
  whichever first fits with no label dropped. Labels slide inward at the
  plot's ends rather than overhang them.
- Value labels are sparse (the maximum, the last, or each of a few
  categories), sit outside their mark, and never collide; a flag ("No
  driver") sits above them.
- An empty chart is replaced by a short statement at the same height, not
  bare axes.

## The six sample pages

1. **Executive overview.** Masthead with logo, title, reporting period,
   generation time and scope. A selected-period row (signups, profiles,
   requests, carpools) and a current-snapshot row (counted users, onboarding
   share, live drivers and riders, in a carpool). A running-total line beside
   search-enabled, live-search and in-carpool bars. Last seen (estimated) and
   conversations (two-way share) as proportion bars. Three observations, then
   the period-versus-snapshot note.
2. **Growth and acquisition.** The running total, then five small multiples
   of new activity per day or week, each on its own scale, incomplete periods
   hollow, and the method notes in the sixth cell. Migration caveats appear
   only when the range reaches back to them.
3. **Marketplace supply and demand.** Live-search headline figures, the
   weekday chart (drivers and riders, "No driver" flagged) with its companion
   table, and the city chart capped at the 12 largest cities plus Unknown and
   Other.
4. **A dense table.** New and cumulative counts per period, five metrics.
5. **A table across pages.** Every city, header repeated (multi-page with the
   large fixture).
6. **A landscape appendix.** The data dictionary, grouped by file, with
   prose columns top-aligned.

## Verification

- `scale.test.ts`, `tokens.test.ts`: tick choice, bounds, mapping, date
  labels for every range; lightness gaps, contrast, minimum sizes, faces.
- `charts.test.ts`: column height proportional to value from one baseline,
  zero and missing told apart, hollow incomplete periods, series order and
  pair gap, thickness cap, label and flag placement, a year of daily labels,
  line points at the scale's coordinate, line breaks at missing values,
  partial shading, bar length proportional to value, long-label wrapping,
  proportion widths and gaps, legend layout, empty states.
- `samples.test.ts`, for an empty database and for 1-, 7-, 30-, 90- and
  365-day ranges, plus a large synthetic set (366 days, 200 cities):
  - nothing outside the printable area;
  - no text over text, and no label over a mark;
  - no chart split across pages, no blank page, and no heading last on a page;
  - accurate page numbers, and table headers repeated on every page;
  - the landscape appendix last;
  - every traced number equal to its CSV cell;
  - population labels present, and the definition-set names absent before
    the appendix.
- Rendered pages: pdf.js in Playwright Chromium, every page of every case,
  inspected by eye. The draw log proves geometry against data; it does not
  prove a page looks right, and the renders caught defects the first tests
  did not (a flag over a value label, colliding pair labels, a truncated
  header, uneven month labels).

## Measurements

Apple M4, Chromium 159 headless, identical fixtures, seven runs per case
(the first reported as cold, the rest as median and worst).

| Case  | Before: median / worst | Before: size, pages | After: median / worst | After: size, pages |
| ----- | ---------------------- | ------------------- | --------------------- | ------------------ |
| empty | 549 / 572 ms           | 914 KiB, 16         | 134 / 145 ms          | 166 KiB, 13        |
| 1d    | 897 / 916 ms           | 1197 KiB, 19        | 138 / 152 ms          | 174 KiB, 13        |
| 7d    | 908 / 927 ms           | 1254 KiB, 19        | 140 / 154 ms          | 176 KiB, 13        |
| 30d   | 919 / 942 ms           | 1400 KiB, 20        | 145 / 160 ms          | 182 KiB, 13        |
| 90d   | 907 / 951 ms           | 1327 KiB, 20        | 141 / 155 ms          | 179 KiB, 13        |
| 365d  | 918 / 953 ms           | 1514 KiB, 20        | 151 / 166 ms          | 191 KiB, 14        |
| large | 1095 / 1142 ms         | 1904 KiB, 26        | 169 / 183 ms          | 212 KiB, 18        |

The two documents are not the same report: "after" is the six sample pages,
"before" is the full SCRUM-832 report. What carries over to phases 3 and 4 is
the cost per element: raster charts took about 60 ms for five; the vector
charts take about 4 ms for twelve. The before PDFs embed 300 dpi PNGs; the
after PDFs hold paths and subset fonts. Font embedding costs about 212 KiB
for the four faces as jsPDF subsets them. Heap figures are approximate (CDP
heap snapshots, not a sampled peak) and are in the PR.

## Left to later phases

- Phase 2 (SCRUM-838): the observation rules, with suppression and
  population checks, replacing the three placeholders.
- Phase 3 (SCRUM-839), done: the Executive report and its download option.
  Marketplace and geography share one section, the weekday and city charts
  side by side. A figure that is not one CSV cell (a share or a ratio)
  logs a `derivation` naming the cells it is computed from, so its test
  recomputes it from the CSVs.
- Phase 4 (SCRUM-840), done: the Detailed report, the complete data package
  with both PDFs, and removal of the raster chart path. Every CSV cell
  SCRUM-832's report printed is still printed, from the same trace. The data
  dictionary keeps every column of `metric_definitions.csv` (source and date
  range included, which the sample dropped); a source, population or
  limitation identical to the row above in the same file prints as "As
  above.", and each file's definition set is stated once, in its heading row.
  It runs to nine landscape pages.
