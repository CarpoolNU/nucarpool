/**
 * `pdfjs-dist` is a development dependency and must never reach the app
 * (SCRUM-833).
 *
 * The end-to-end journey for the admin reports parses the downloaded PDFs
 * with it (`e2e/support/pdf.ts`), and local inspection tooling renders them.
 * Nothing the app ships has any use for a PDF reader. A PDF reader is also a
 * parser of hostile input with a history: CVE-2024-4367 let a crafted PDF run
 * script, fixed in 4.2.67. So it is pinned in `devDependencies`, above that
 * fix, and this fails if any file under `src/` imports it, in any form a
 * bundler would follow.
 *
 * **Why the import graph rather than a string search.** A comment explaining
 * why `src/` does not use pdf.js is fine and should stay possible. What must
 * not exist is a module specifier, which `ts.preProcessFile` reads exactly as
 * the compiler does: static imports, `export ... from`, `import()` and
 * `require()`. The samples below prove the scan sees each form.
 *
 * This runs in the `node` project: it reads files.
 */

import { readFileSync, readdirSync } from "fs";
import path from "path";
import ts from "typescript";

const repoRoot = __dirname;
const scanRoot = path.join(repoRoot, "src");

const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;

const filesUnder = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return filesUnder(full);
    return SOURCE.test(entry.name) ? [full] : [];
  });

/** Every module specifier a file names, as the compiler reads them. */
const specifiersOf = (text: string) =>
  ts
    .preProcessFile(
      text,
      /* readImportFiles */ true,
      /* detectJavaScriptImports */ true,
    )
    .importedFiles.map((file) => file.fileName);

const namesPdfjs = (specifier: string) =>
  specifier === "pdfjs-dist" || specifier.startsWith("pdfjs-dist/");

/** `a.b.c` at or above `x.y.z`, numerically. */
const atLeast = (version: string, floor: string) => {
  const [a, b] = [version, floor].map((v) => v.split(".").map(Number));
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index];
  }
  return true;
};

const packageJson = JSON.parse(
  readFileSync(path.join(repoRoot, "package.json"), "utf8"),
) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

describe("pdfjs-dist stays a development dependency", () => {
  it("is imported by no file under src/", () => {
    const offenders = filesUnder(scanRoot).flatMap((file) =>
      specifiersOf(readFileSync(file, "utf8"))
        .filter(namesPdfjs)
        .map((specifier) => `${path.relative(repoRoot, file)}: ${specifier}`),
    );
    expect(offenders).toEqual([]);
  });

  it("sees every form of import a bundler would follow", () => {
    const samples = [
      'import * as pdfjs from "pdfjs-dist";',
      'import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";',
      'export { getDocument } from "pdfjs-dist";',
      'const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");',
      'const pdfjs = require("pdfjs-dist");',
      'import type { PDFDocumentProxy } from "pdfjs-dist";',
    ];
    for (const sample of samples)
      expect(specifiersOf(sample).some(namesPdfjs)).toBe(true);
    // And not a mention in prose, or a package that merely starts alike.
    expect(specifiersOf("// pdfjs-dist is dev-only").some(namesPdfjs)).toBe(
      false,
    );
    expect(namesPdfjs("pdfjs-distant")).toBe(false);
  });

  it("is pinned exactly, in devDependencies only, at or above the CVE-2024-4367 fix", () => {
    expect(packageJson.dependencies?.["pdfjs-dist"]).toBeUndefined();
    const pinned = packageJson.devDependencies?.["pdfjs-dist"];
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    expect(atLeast(pinned!, "4.2.67")).toBe(true);
  });

  it("compares versions numerically", () => {
    expect(atLeast("4.2.67", "4.2.67")).toBe(true);
    expect(atLeast("4.10.38", "4.2.67")).toBe(true);
    expect(atLeast("6.5.438", "4.2.67")).toBe(true);
    expect(atLeast("4.2.66", "4.2.67")).toBe(false);
    expect(atLeast("3.11.174", "4.2.67")).toBe(false);
  });
});
