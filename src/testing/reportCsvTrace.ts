import type { CsvFile } from "../utils/adminExportFiles";
import type { Trace } from "../utils/adminReport/trace";

/**
 * Reading a printed report number back out of the CSVs of the same export
 * (SCRUM-832): the check that the PDF says what the spreadsheet says.
 *
 * Test support only; imported by no production module.
 */

/** RFC 4180 rows: quoted fields with doubled quotes, commas and newlines inside. */
export const parseCsv = (text: string): string[][] => {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }
  row.push(field);
  rows.push(row);
  return rows;
};

/** The column of a file, header row removed, by its exact header. */
export const csvColumn = (
  files: readonly CsvFile[],
  stem: string,
  column: string,
): string[] => {
  const file = files.find((candidate) => candidate.stem === stem);
  if (!file) throw new Error(`No CSV with stem ${stem}`);
  const [header, ...rows] = parseCsv(file.contents);
  const index = header.indexOf(column);
  if (index === -1) throw new Error(`No column ${column} in ${stem}`);
  return rows.map((row) => row[index]);
};

/** What the CSV holds for a trace, as text. */
export const csvValueFor = (
  files: readonly CsvFile[],
  trace: Trace,
): string => {
  const column = csvColumn(files, trace.stem, trace.column);
  if (trace.row === "sum") {
    return String(column.reduce((sum, cell) => sum + Number(cell), 0));
  }
  const cell = column[trace.row];
  if (cell === undefined) {
    throw new Error(`No row ${trace.row} in ${trace.stem}.${trace.column}`);
  }
  return cell;
};

/** The dashboard's ways of printing "no value", each a blank CSV cell. */
const BLANK_SPELLINGS = new Set(["", "-", "—", "n/a *"]);

/**
 * Printed text as the CSV would write it: thousands separators dropped, and
 * a blank for the dashboard's "nothing to show" spellings.
 */
export const asCsvText = (printed: string): string =>
  BLANK_SPELLINGS.has(printed)
    ? ""
    : printed.replace(/(\d),(?=\d{3}\b)/g, "$1");

/** Whether a printed value equals its CSV cell, under the trace's format. */
export const printedMatchesCsv = (
  printed: string,
  trace: Trace,
  files: readonly CsvFile[],
): { ok: boolean; csv: string } => {
  const csv = csvValueFor(files, trace);
  if (trace.format === "round1") {
    const expected =
      csv === "" ? "" : String(Math.round(Number(csv) * 10) / 10);
    return { ok: asCsvText(printed) === expected, csv };
  }
  return { ok: asCsvText(printed) === csv, csv };
};
