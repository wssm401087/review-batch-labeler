/** Small RFC 4180-style CSV reader/writer with quoted commas, quotes and newlines. */
export function parseCsv(text) {
  const source = String(text).replace(/^\uFEFF/, "");
  const records = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  let justClosedQuote = false;
  let i = 0;

  const finishRow = () => {
    row.push(field);
    records.push(row);
    row = [];
    field = "";
    justClosedQuote = false;
  };

  while (i < source.length) {
    const char = source[i];
    if (inQuotes) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        justClosedQuote = true;
        i += 1;
        continue;
      }
      field += char;
      i += 1;
      continue;
    }

    if (justClosedQuote) {
      if (char === ",") {
        row.push(field);
        field = "";
        justClosedQuote = false;
        i += 1;
        continue;
      }
      if (char === "\r" || char === "\n") {
        if (char === "\r" && source[i + 1] === "\n") i += 1;
        finishRow();
        i += 1;
        continue;
      }
      throw new Error(`Malformed CSV: unexpected character after a closing quote near character ${i}.`);
    }

    if (char === '"') {
      if (field !== "") throw new Error(`Malformed CSV: quote inside an unquoted field near character ${i}.`);
      inQuotes = true;
      i += 1;
    } else if (char === ",") {
      row.push(field);
      field = "";
      i += 1;
    } else if (char === "\r" || char === "\n") {
      if (char === "\r" && source[i + 1] === "\n") i += 1;
      finishRow();
      i += 1;
    } else {
      field += char;
      i += 1;
    }
  }

  if (inQuotes) throw new Error("Malformed CSV: a quoted field was not closed.");
  if (justClosedQuote || field !== "" || row.length > 0) finishRow();
  return records.filter((record) => record.some((value) => value !== ""));
}

export function tableFromCsv(text) {
  const records = parseCsv(text);
  if (records.length === 0) throw new Error("CSV is empty.");
  const header = records[0].map((name) => name.trim());
  if (header.some((name) => !name)) throw new Error("CSV header contains an empty column name.");
  const seen = new Set();
  for (const name of header) {
    if (seen.has(name)) throw new Error(`CSV header contains duplicate column: ${name}`);
    seen.add(name);
  }
  const rows = records.slice(1).map((record, index) => {
    if (record.length !== header.length) {
      throw new Error(`CSV data row ${index + 1} has ${record.length} field(s); header has ${header.length}.`);
    }
    return Object.fromEntries(header.map((name, column) => [name, record[column]]));
  });
  return { header, rows };
}

function escapeCell(value) {
  const text = value == null ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function stringifyCsv(header, rows, { bom = true } = {}) {
  const lines = [header, ...rows].map((cells) => cells.map(escapeCell).join(","));
  return `${bom ? "\uFEFF" : ""}${lines.join("\r\n")}\r\n`;
}
