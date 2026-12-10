import fs from "fs";
import path from "path";
import type { ReportFonts, ReportLogo } from "../utils/adminReport/document";

/**
 * The embedded report fonts and logo, read from `public/` for the PDF tests
 * (SCRUM-837): the same bytes the browser fetches, so text is measured in
 * the real faces. Test support only; imported by no production module.
 */

const PUBLIC = path.join(__dirname, "../../public");

const base64 = (file: string) =>
  fs.readFileSync(path.join(PUBLIC, file)).toString("base64");

export const REPORT_FONTS: ReportFonts = {
  montserratRegular: base64("fonts/report/Montserrat-Regular.ttf"),
  montserratBold: base64("fonts/report/Montserrat-Bold.ttf"),
  latoRegular: base64("fonts/report/Lato-Regular.ttf"),
  latoBold: base64("fonts/report/Lato-Bold.ttf"),
};

export const REPORT_LOGO: ReportLogo = {
  dataUrl: `data:image/png;base64,${base64("logo.png")}`,
};
