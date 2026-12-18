import type { PortfolioEvent, PortfolioEventType } from "../types";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { getPdfjs } from "./pdfWorker";

// A parsed share event before ECB rates are attached. Comes from two inputs:
//   - ESPP buys ← BenefitHistory.xlsx     (sheet "ESPP", Record Type "Purchase")
//   - RSU vests ← BenefitHistory.xlsx     (sheet "Restricted Stock")
//   - Sells     ← Trade Confirmation PDFs (gross execution Price)
export interface RawPortfolioEvent {
  date: string; // YYYY-MM-DD
  type: PortfolioEventType;
  shares: number;
  pricePerShareUSD: number;
  symbol?: string;
  source: string;
  notes?: string;
  // True when the sell comes from an eTrade daily confirmation ("These
  // transactions are confirmed…"), which lists every trade of that day. eTrade
  // hands out the same daily document once per trade, so the importer
  // collapses copies of these (see mergeImportedEvents).
  fromDailyConfirmation?: boolean;
}

export interface FileParseResult {
  events: RawPortfolioEvent[];
  warnings: string[];
}

const MONTHS: Record<string, string> = {
  JAN: "01", FEB: "02", MAR: "03", APR: "04", MAY: "05", JUN: "06",
  JUL: "07", AUG: "08", SEP: "09", OCT: "10", NOV: "11", DEC: "12",
};

// Accepts the date shapes eTrade emits: "05-JUN-2024", "06/05/2024" (MM/DD/YYYY),
// "05-15-2021" (MM-DD-YYYY), ISO, Excel serial numbers, and Date.
function normalizeDate(raw: unknown): string {
  if (raw == null) return "";
  if (raw instanceof Date && !isNaN(raw.getTime())) {
    return `${raw.getUTCFullYear()}-${String(raw.getUTCMonth() + 1).padStart(2, "0")}-${String(raw.getUTCDate()).padStart(2, "0")}`;
  }
  const s = String(raw).trim();
  if (!s) return "";

  // 05-JUN-2024
  const dmy = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
  if (dmy) {
    const mon = MONTHS[dmy[2].toUpperCase()];
    if (mon) return `${dmy[3]}-${mon}-${dmy[1].padStart(2, "0")}`;
  }

  // MM/DD/YYYY
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (us) return `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;

  // MM/DD/YY  (older eTrade confirmations — always 2000s)
  const usShort = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2})$/);
  if (usShort)
    return `20${usShort[3]}-${usShort[1].padStart(2, "0")}-${usShort[2].padStart(2, "0")}`;

  // MM-DD-YYYY
  const usDash = s.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
  if (usDash)
    return `${usDash[3]}-${usDash[1].padStart(2, "0")}-${usDash[2].padStart(2, "0")}`;

  // Already ISO
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);

  // Excel serial date
  const num = Number(s);
  if (!isNaN(num) && num > 40000 && num < 60000) {
    const d = new Date(Math.round((num - 25569) * 86400 * 1000));
    if (!isNaN(d.getTime()))
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  }

  return "";
}

function parseMoney(raw: unknown): number {
  if (raw == null) return NaN;
  const s = String(raw).replace(/[$,€\s]/g, "").trim();
  if (s === "" || s === "--" || s.toUpperCase() === "N/A") return NaN;
  return parseFloat(s);
}

function parseQty(raw: unknown): number {
  if (raw == null) return NaN;
  const s = String(raw).replace(/,/g, "").trim();
  if (s === "" || s === "--" || s.toUpperCase() === "N/A") return NaN;
  return parseFloat(s);
}

// ---------------------------------------------------------------------------
// BenefitHistory.xlsx → ESPP purchases + RSU vests
// ---------------------------------------------------------------------------
// One file carries both acquisition types on separate sheets: "ESPP" holds the
// ESPP purchases, "Restricted Stock" holds the RSU vest schedule. Parsing both
// here means the user only needs this single spreadsheet for all acquisitions.
type XlsxModule = typeof import("xlsx");
type Workbook = ReturnType<XlsxModule["read"]>;

export async function parseBenefitHistory(
  file: File,
): Promise<FileParseResult> {
  const XLSX = await import("xlsx");
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf, { type: "array", cellDates: true });

  const warnings: string[] = [];
  const events: RawPortfolioEvent[] = [];

  const espp = parseEsppSheet(XLSX, wb, warnings);
  events.push(...espp);

  const rsu = parseRestrictedStockSheet(XLSX, wb, warnings);
  events.push(...rsu);

  if (events.length === 0)
    warnings.push(
      "Keine ESPP-Käufe oder RSU-Vestings in BenefitHistory.xlsx gefunden.",
    );
  return { events, warnings };
}

// Sheet "ESPP" → BUY events. Cost basis under Austrian law is the fair market
// value at purchase (Purchase Date FMV), NOT the discounted price actually paid
// — the discount is taxed separately as a payroll benefit. Matches tax-etrade.
function parseEsppSheet(
  XLSX: XlsxModule,
  wb: Workbook,
  warnings: string[],
): RawPortfolioEvent[] {
  const sheetName = wb.SheetNames.find((n) => n.trim().toLowerCase() === "espp");
  if (!sheetName) return [];

  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(
    wb.Sheets[sheetName],
    { defval: "" },
  );

  const events: RawPortfolioEvent[] = [];
  for (const row of rows) {
    if (String(row["Record Type"]).trim() !== "Purchase") continue;

    const date = normalizeDate(row["Purchase Date"]);
    const shares = parseQty(row["Purchased Qty."]);
    const priceUSD = parseMoney(row["Purchase Date FMV"]);

    if (!date || !(shares > 0) || !(priceUSD > 0)) {
      warnings.push(
        `ESPP-Zeile übersprungen (Datum/Menge/Preis unvollständig): ${date || "?"}`,
      );
      continue;
    }
    events.push({
      date,
      type: "BUY",
      shares,
      pricePerShareUSD: priceUSD,
      symbol: String(row["Symbol"] ?? "").trim() || undefined,
      source: "ESPP",
      notes: "ESPP-Kauf",
    });
  }
  return events;
}

// Sheet "Restricted Stock" → VEST events. This sheet is a flattened dump where
// each record type reuses columns, so it's read positionally (by column index)
// rather than by header name. Three row kinds are correlated by grant number:
//   - "Event" / "Shares released"  → NET shares that actually enter the depot
//   - "Vest Schedule"              → vest date + GROSS vested qty (per schedule)
//   - "Tax Withholding"            → Taxable Gain for that schedule
// The FMV per share at vest (the cost basis) is not stored directly, but the
// taxable income recognised at vest equals grossVestedQty × FMV, so
//   FMV = TaxableGain ÷ grossVestedQty.
// The depot acquisition uses the NET released shares (sell-to-cover shares never
// land in the depot) at that FMV. Verified to reproduce the RSU PDFs exactly.
const RS_COL = {
  recordType: 0,
  grant: 10,
  eventDate: 21,
  eventType: 22,
  eventQty: 23,
  schedulePeriod: 24,
  scheduleVestDate: 25,
  scheduleGrossQty: 27,
  taxableGain: 39,
} as const;

function parseRestrictedStockSheet(
  XLSX: XlsxModule,
  wb: Workbook,
  warnings: string[],
): RawPortfolioEvent[] {
  const sheetName = wb.SheetNames.find(
    (n) => n.trim().toLowerCase() === "restricted stock",
  );
  if (!sheetName) return [];

  const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[sheetName], {
    header: 1,
    defval: "",
  });

  // NET released shares, keyed by `${grant}|${vestDate}`.
  const released = new Map<string, number>();
  // Per-schedule vest date + GROSS vested qty, keyed by `${grant}|${period}`.
  const schedules = new Map<string, { date: string; grossQty: number }>();
  // Taxable gain, keyed by `${grant}|${period}`.
  const gains = new Map<string, number>();

  for (const row of rows) {
    const recordType = String(row[RS_COL.recordType] ?? "").trim();
    const grant = String(row[RS_COL.grant] ?? "").trim();

    if (recordType === "Event") {
      if (String(row[RS_COL.eventType] ?? "").trim() !== "Shares released")
        continue;
      const date = normalizeDate(row[RS_COL.eventDate]);
      const qty = parseQty(row[RS_COL.eventQty]);
      if (date && qty > 0) released.set(`${grant}|${date}`, qty);
    } else if (recordType === "Vest Schedule") {
      const period = String(row[RS_COL.schedulePeriod] ?? "").trim();
      const date = normalizeDate(row[RS_COL.scheduleVestDate]);
      const grossQty = parseQty(row[RS_COL.scheduleGrossQty]);
      if (period && date) schedules.set(`${grant}|${period}`, { date, grossQty });
    } else if (recordType === "Tax Withholding") {
      const period = String(row[RS_COL.schedulePeriod] ?? "").trim();
      const gain = parseMoney(row[RS_COL.taxableGain]);
      if (period && gain > 0) gains.set(`${grant}|${period}`, gain);
    }
  }

  const events: RawPortfolioEvent[] = [];
  for (const [key, schedule] of schedules) {
    const gain = gains.get(key);
    const grant = key.split("|")[0];
    // No taxable gain or no gross qty → not yet vested/released. Skip silently.
    if (gain == null || !(schedule.grossQty > 0)) continue;

    const netShares = released.get(`${grant}|${schedule.date}`);
    // Vested but nothing released into the depot (e.g. fully withheld) → no
    // acquisition. Skip silently.
    if (netShares == null || !(netShares > 0)) continue;

    events.push({
      date: schedule.date,
      type: "VEST",
      shares: netShares,
      pricePerShareUSD: gain / schedule.grossQty,
      source: "RSU",
      notes: `RSU-Vesting (BenefitHistory, Grant ${grant})`,
    });
  }

  if (schedules.size > 0 && events.length === 0)
    warnings.push(
      'Tabellenblatt "Restricted Stock" gefunden, aber keine freigegebenen RSU-Vestings ableitbar.',
    );
  return events;
}

// ---------------------------------------------------------------------------
// PDF text extraction
// ---------------------------------------------------------------------------
// Returns one joined text string per page. Reads all pages: trade-confirmation
// PDFs bundle many confirmations (one transaction per page).
async function extractPdfPages(file: File): Promise<string[]> {
  const pdfjsLib = await getPdfjs();

  const arrayBuffer = await file.arrayBuffer();
  let doc: PDFDocumentProxy;
  try {
    doc = await pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer) })
      .promise;
  } catch (e) {
    throw new Error(
      `PDF konnte nicht gelesen werden: ${e instanceof Error ? e.message : String(e)}`,
    );
  }

  const pages: string[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    pages.push(
      (content.items as { str: string }[]).map((i) => i.str).join(" "),
    );
  }
  return pages;
}

// ---------------------------------------------------------------------------
// Trade Confirmation PDF → sell orders
// ---------------------------------------------------------------------------
// eTrade's per-trade confirmations carry the GROSS execution price ("Price" /
// "Principal"), which is the figure Austrian tax requires (transaction costs
// are not deductible at the 27.5% special rate, §27a Abs 4 / §20 Abs 2 EStG).
// This is the compliant sell source — unlike the G&L report, which only gives
// net proceeds. A page usually holds one transaction, but same-day sells can
// share a page; the "Conditions and Disclosures" pages have no
// "Transaction Type:" line.
//
// Two layout variants exist:
//
//   New (2023+)  — vertical key-value layout:
//     "Transaction Type: Sold"
//     Data row:  "MM/DD/YYYY  MM/DD/YYYY  <qty>  [USD]  <price>"  (no $ prefix;
//                the Currency column appears from September 2026)
//     Symbol on separate line: "Symbol / CUSIP / ISIN: DT / ..."
//
//   Old (pre-2023) — tabular layout with BUY/SELL column:
//     Data row:  "MM/DD/YY  MM/DD/YY  <mkt>  <SYM>  SELL  <qty>  $<price>"
//     No "Transaction Type:" label; transaction type is in the data row.

// New-format transaction label, one per transaction on the page.
const NEW_CONFIRMATION_TYPE = /Transaction Type:\s*(Sold(?:\s+Short)?|Bought)/gi;

// New-format data row: "<TradeDate> <SettlementDate> <Quantity> [<Currency>]
// <Price>". The two consecutive dates identify it. Since September 2026
// eTrade prints a Currency column (e.g. "USD") between quantity and price.
const NEW_CONFIRMATION_ROW =
  /(\d{2}\/\d{2}\/\d{4})\s+\d{2}\/\d{2}\/\d{4}\s+([\d,]+(?:\.\d+)?)\s+(?:[A-Z]{3}\s+)?([\d,]+(?:\.\d+)?)/g;

// Old-format data row: TradeDate SettlDate MKT/CPT Symbol SELL Qty $Price ...
// [\s\S]*? skips the MKT/CPT field (e.g. "6 1") which may contain spaces.
const OLD_CONFIRMATION_ROW =
  /(\d{2}\/\d{2}\/\d{2})\s+\d{2}\/\d{2}\/\d{2}[\s\S]*?\b([A-Z]{1,6}(?:\.[A-Z]+)?)\s+SELL\s+([\d,]+(?:\.\d+)?)\s+\$([\d,]+(?:\.\d+)?)/;

function parseTradeConfirmations(
  pages: string[],
  fileName: string,
): FileParseResult {
  const warnings: string[] = [];
  const events: RawPortfolioEvent[] = [];

  // Sells from the new layout; flagged as daily-confirmation sells below.
  const newFormatSells: RawPortfolioEvent[] = [];
  let newFormatTrades = 0;

  for (const page of pages) {
    const types = [...page.matchAll(NEW_CONFIRMATION_TYPE)].map((m) =>
      m[1].trim(),
    );

    if (types.length > 0) {
      // ── New format (2023+) ──────────────────────────────────────────────
      // A page may hold several transactions (e.g. two sells on the same
      // day). The "Transaction Type:" labels and the data rows each appear
      // in transaction order, so the i-th label belongs to the i-th row.
      const rows = [...page.matchAll(NEW_CONFIRMATION_ROW)];
      if (rows.length === 0) {
        if (types.some((t) => /^Sold/i.test(t)))
          warnings.push(`${fileName}: Handelszeile nicht gefunden (übersprungen).`);
        continue;
      }
      if (rows.length !== types.length) {
        warnings.push(
          `${fileName}: ${types.length} Transaktionen, aber ${rows.length} Handelszeilen erkannt (Seite übersprungen).`,
        );
        continue;
      }

      newFormatTrades += rows.length;
      rows.forEach((row, i) => {
        // Only sales feed the moving-average engine; acquisitions come from
        // BenefitHistory.xlsx (ESPP buys + RSU vests).
        if (!/^Sold/i.test(types[i])) return;

        const date = normalizeDate(row[1]);
        const shares = parseQty(row[2]);
        const priceUSD = parseMoney(row[3]);

        if (!date || !(shares > 0) || !(priceUSD > 0)) {
          warnings.push(`${fileName}: Werte ungültig (Datum/Menge/Preis).`);
          return;
        }

        // The symbol line follows its own data row.
        const symbol = page
          .slice(row.index! + row[0].length)
          .match(/Symbol\s*\/\s*CUSIP[^:]*:\s*([A-Za-z.]+)/)?.[1]
          ?.trim();

        newFormatSells.push({
          date,
          type: "SELL",
          shares,
          pricePerShareUSD: priceUSD,
          symbol: symbol || undefined,
          source: "Confirmation",
          notes: "Verkauf (Trade Confirmation)",
        });
      });
    } else {
      // ── Old format (pre-2023) ───────────────────────────────────────────
      // "Transaction Type:" label is absent; SELL appears in the table row.
      // Boilerplate pages (Terms & Conditions) have no matching data row.
      const oldRow = page.match(OLD_CONFIRMATION_ROW);
      if (!oldRow) continue;

      const date = normalizeDate(oldRow[1]); // MM/DD/YY → handled by normalizeDate
      const symbol = oldRow[2];
      const shares = parseQty(oldRow[3]);
      const priceUSD = parseMoney(oldRow[4]); // captured without $

      if (!date || !(shares > 0) || !(priceUSD > 0)) {
        warnings.push(`${fileName}: Werte ungültig (Datum/Menge/Preis) [altes Format].`);
        continue;
      }

      events.push({
        date,
        type: "SELL",
        shares,
        pricePerShareUSD: priceUSD,
        symbol: symbol || undefined,
        source: "Confirmation",
        notes: "Verkauf (Trade Confirmation)",
      });
    }
  }

  // A daily confirmation lists every trade of its day, and eTrade hands out
  // the same document once per trade. Recognise it by its wording, or by it
  // holding more than one trade, so a rewording can't silently switch off
  // the deduplication in mergeImportedEvents.
  const isDaily =
    newFormatTrades > 1 ||
    pages.some((p) => /These transactions are confirmed/i.test(p));
  for (const e of newFormatSells)
    events.push(isDaily ? { ...e, fromDailyConfirmation: true } : e);

  if (events.length === 0)
    warnings.push(`${fileName}: Keine Verkaufs-Bestätigungen gefunden.`);
  return { events, warnings };
}

// Adds one file's events to those already collected in this import and
// returns the combined list plus how many incoming events were dropped.
// Ordinary events are always added: two identical fills on the same day are
// distinct sales. A daily confirmation, however, lists the complete day, so
// for its sells only as many copies of an identical (date, shares, price)
// trade are added as are still missing; the rest are the same trades seen
// in another copy of that day's document.
export function mergeImportedEvents(
  collected: readonly RawPortfolioEvent[],
  incoming: readonly RawPortfolioEvent[],
): { events: RawPortfolioEvent[]; skipped: number } {
  const key = (e: RawPortfolioEvent) =>
    `${e.date}|${e.type}|${e.shares}|${e.pricePerShareUSD}`;
  const have = new Map<string, number>();
  for (const e of collected) have.set(key(e), (have.get(key(e)) ?? 0) + 1);

  const events = [...collected];
  const seenInFile = new Map<string, number>();
  let skipped = 0;
  for (const e of incoming) {
    if (e.fromDailyConfirmation) {
      const k = key(e);
      const nth = (seenInFile.get(k) ?? 0) + 1;
      seenInFile.set(k, nth);
      if (nth <= (have.get(k) ?? 0)) {
        skipped++;
        continue;
      }
    }
    events.push(e);
  }
  return { events, skipped };
}

// Dispatch a dropped/selected file to the right parser by extension + content.
export async function parseEtradeInputFile(
  file: File,
): Promise<FileParseResult> {
  const name = file.name.toLowerCase();
  // PDFs are Trade Confirmations (sells). Acquisitions (ESPP buys + RSU vests)
  // come from BenefitHistory.xlsx, so no other PDF type is expected.
  if (name.endsWith(".pdf")) {
    const pages = await extractPdfPages(file);
    return parseTradeConfirmations(pages, file.name);
  }

  // The only spreadsheet input is BenefitHistory.xlsx (ESPP buys + RSU vests).
  // Sells come exclusively from Trade Confirmation PDFs (gross execution price).
  if (name.endsWith(".xlsx") || name.endsWith(".xls")) {
    return parseBenefitHistory(file);
  }

  return {
    events: [],
    warnings: [
      `${file.name}: nicht unterstütztes Format (erwartet .xlsx oder .pdf).`,
    ],
  };
}

