// CSV and JSON export, and a CSV reader for combining files.

import { COLUMNS, COUNT_COLUMNS } from "./scraper.js";

// Excel needs this mark to read UTF-8 (emoji, accents) correctly. The Python
// script's combine command reads files with or without it.
const BOM = "﻿";

function csvField(v) {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvHeader() {
  return BOM + COLUMNS.join(",") + "\r\n";
}

export function csvRows(rows) {
  let out = "";
  for (const row of rows) out += COLUMNS.map((c) => csvField(row[c])).join(",") + "\r\n";
  return out;
}

// Pieces of a CSV file, for new Blob(parts). Accepts arrays of rows so large
// collections can be written day by day.
export function csvParts(rowGroups) {
  const parts = [csvHeader()];
  for (const rows of rowGroups) if (rows.length) parts.push(csvRows(rows));
  return parts;
}

export function jsonParts(rowGroups) {
  const parts = ["["];
  let first = true;
  for (const rows of rowGroups) {
    for (const row of rows) {
      const obj = {};
      for (const c of COLUMNS) obj[c] = row[c] === undefined ? "" : row[c];
      parts.push((first ? "\n  " : ",\n  ") + JSON.stringify(obj, null, 2).replace(/\n/g, "\n  "));
      first = false;
    }
  }
  parts.push(first ? "]\n" : "\n]\n");
  return parts;
}

// RFC 4180 CSV parser. Returns an array of arrays of strings.
export function parseCsv(text) {
  if (text.startsWith(BOM)) text = text.slice(1);
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

// Read a CSV of posts (from this page or the Python script) into rows.
export function postsFromCsv(text) {
  const [header, ...lines] = parseCsv(text);
  if (!header || !header.includes("uri")) {
    throw new Error("it doesn't have a uri column, so it isn't a file of Bluesky posts from this tool");
  }
  return lines.map((cells) => {
    const row = {};
    header.forEach((name, i) => (row[name] = cells[i] === undefined ? "" : cells[i]));
    for (const c of COLUMNS) if (!(c in row)) row[c] = "";
    for (const c of COUNT_COLUMNS) row[c] = Number.parseInt(row[c], 10) || 0;
    return row;
  });
}
