import { isSafeHttpUrl, sanitizePlainText } from "../../security/validation";

export const MAX_CSV_ROWS = 1000;

export interface ParsedGuestRow {
  rowNumber: number;
  displayName: string;
  salutation: string;
  partySizeLimit: number;
  eventSlugs: string[];
  contactPhone: string | null;
  facebookUrl: string | null;
  notes: string | null;
}

export interface CsvRowError {
  rowNumber: number;
  field: string;
  message: string;
}

export interface CsvDuplicateWarning {
  rowNumber: number;
  displayName: string;
  source: "within_csv" | "existing_guest";
  existingGuestId?: string;
}

export interface CsvParseResult {
  totalRows: number;
  validRows: ParsedGuestRow[];
  errors: CsvRowError[];
  duplicateWarnings: CsvDuplicateWarning[];
}

/**
 * RFC 4180 compliant UTF-8 CSV parser (supports quoted commas, escaped quotes, CRLF/LF, BOM).
 * Never evaluates spreadsheet formulas or macros.
 */
export function parseCsvMatrix(rawCsv: string): string[][] {
  const cleaned = rawCsv.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        row.push(field);
        field = "";
      } else if (ch === "\r") {
        if (cleaned[i + 1] === "\n") {
          i++;
        }
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      } else if (ch === "\n") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      } else {
        field += ch;
      }
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => r.some((cell) => cell.trim().length > 0));
}

function normalizeHeader(h: string): string {
  return h.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function normalizeNameKey(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLocaleLowerCase("vi");
}

export function validateGuestCsv(
  rawCsv: string,
  validEventSlugs: Set<string>,
  existingGuestsByName: Map<string, string>,
): CsvParseResult {
  const matrix = parseCsvMatrix(rawCsv);
  if (matrix.length < 2) {
    return {
      totalRows: 0,
      validRows: [],
      errors: [{ rowNumber: 1, field: "csv", message: "CSV must include header and at least one guest row" }],
      duplicateWarnings: [],
    };
  }

  const headers = matrix[0]!.map(normalizeHeader);
  const colIndex = new Map<string, number>();
  headers.forEach((h, idx) => colIndex.set(h, idx));

  const nameIdx = colIndex.get("display_name") ?? colIndex.get("name");
  if (nameIdx === undefined) {
    return {
      totalRows: matrix.length - 1,
      validRows: [],
      errors: [{ rowNumber: 1, field: "header", message: "Missing required column: display_name" }],
      duplicateWarnings: [],
    };
  }

  const dataRows = matrix.slice(1);
  if (dataRows.length > MAX_CSV_ROWS) {
    return {
      totalRows: dataRows.length,
      validRows: [],
      errors: [
        {
          rowNumber: 1,
          field: "csv",
          message: `CSV exceeds maximum allowed ${MAX_CSV_ROWS} rows per import`,
        },
      ],
      duplicateWarnings: [],
    };
  }

  const salutationIdx = colIndex.get("salutation");
  const limitIdx = colIndex.get("party_size_limit");
  const eventsIdx = colIndex.get("event_slugs") ?? colIndex.get("event_slug") ?? colIndex.get("event_id");
  const phoneIdx = colIndex.get("contact_phone") ?? colIndex.get("phone");
  const fbIdx = colIndex.get("facebook_url");
  const notesIdx = colIndex.get("notes");

  const validRows: ParsedGuestRow[] = [];
  const errors: CsvRowError[] = [];
  const duplicateWarnings: CsvDuplicateWarning[] = [];
  const seenInCsv = new Set<string>();

  for (let i = 0; i < dataRows.length; i++) {
    const cells = dataRows[i]!;
    const rowNumber = i + 2;

    const rawName = sanitizePlainText(cells[nameIdx] ?? "");
    if (!rawName) {
      errors.push({ rowNumber, field: "display_name", message: "display_name is required" });
      continue;
    }
    if (rawName.length > 120) {
      errors.push({ rowNumber, field: "display_name", message: "display_name exceeds 120 characters" });
      continue;
    }

    const rawSalutation = salutationIdx !== undefined ? sanitizePlainText(cells[salutationIdx] ?? "") : "";
    const salutation = rawSalutation || "Thân mời";
    if (salutation.length > 80) {
      errors.push({ rowNumber, field: "salutation", message: "salutation exceeds 80 characters" });
      continue;
    }

    let partySizeLimit = 2;
    if (limitIdx !== undefined && (cells[limitIdx] ?? "").trim() !== "") {
      const parsedLimit = Number((cells[limitIdx] ?? "").trim());
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 20) {
        errors.push({
          rowNumber,
          field: "party_size_limit",
          message: "party_size_limit must be an integer between 1 and 20",
        });
        continue;
      }
      partySizeLimit = parsedLimit;
    }

    const rawEvents = eventsIdx !== undefined ? (cells[eventsIdx] ?? "").trim() : "";
    const eventSlugs = rawEvents
      ? rawEvents
          .split(/[|;]/)
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      : [];

    const unknownEvent = eventSlugs.find((slug) => !validEventSlugs.has(slug));
    if (unknownEvent) {
      errors.push({
        rowNumber,
        field: "event_slugs",
        message: `Unknown event slug "${unknownEvent}" for this wedding`,
      });
      continue;
    }

    const rawPhone = phoneIdx !== undefined ? sanitizePlainText(cells[phoneIdx] ?? "") : "";
    if (rawPhone.length > 30) {
      errors.push({ rowNumber, field: "contact_phone", message: "contact_phone exceeds 30 characters" });
      continue;
    }

    const rawFb = fbIdx !== undefined ? (cells[fbIdx] ?? "").trim() : "";
    if (rawFb && (!isSafeHttpUrl(rawFb) || rawFb.length > 300)) {
      errors.push({
        rowNumber,
        field: "facebook_url",
        message: "facebook_url must be a valid http(s) URL (<= 300 chars)",
      });
      continue;
    }

    const rawNotes = notesIdx !== undefined ? sanitizePlainText(cells[notesIdx] ?? "") : "";
    if (rawNotes.length > 300) {
      errors.push({ rowNumber, field: "notes", message: "notes exceeds 300 characters" });
      continue;
    }

    const nameKey = normalizeNameKey(rawName);
    if (seenInCsv.has(nameKey)) {
      duplicateWarnings.push({
        rowNumber,
        displayName: rawName,
        source: "within_csv",
      });
    } else if (existingGuestsByName.has(nameKey)) {
      duplicateWarnings.push({
        rowNumber,
        displayName: rawName,
        source: "existing_guest",
        existingGuestId: existingGuestsByName.get(nameKey),
      });
    }
    seenInCsv.add(nameKey);

    validRows.push({
      rowNumber,
      displayName: rawName,
      salutation,
      partySizeLimit,
      eventSlugs,
      contactPhone: rawPhone || null,
      facebookUrl: rawFb || null,
      notes: rawNotes || null,
    });
  }

  return {
    totalRows: dataRows.length,
    validRows,
    errors,
    duplicateWarnings,
  };
}
