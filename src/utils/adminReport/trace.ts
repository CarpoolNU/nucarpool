/**
 * Where a printed number lives in the CSVs of the same export (SCRUM-832):
 * the file's stem, the column header, and the data row (0-based, after the
 * header), or `"sum"` for a total of the whole column. `round1` marks a
 * number printed to one decimal place while the CSV keeps every digit.
 *
 * Every number both PDF reports print carries one, and the tests read the
 * cell back out of the export's CSVs to check the PDF says what they say.
 */
export type Trace = {
  stem: string;
  column: string;
  row: number | "sum";
  format?: "round1";
};
