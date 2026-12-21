import test from "node:test";
import assert from "node:assert/strict";
import { parseCsv, stringifyCsv, tableFromCsv } from "../src/csv.mjs";
import { FormatError, parseClassification } from "../src/cli.mjs";

test("CSV parser handles BOM, quoted commas, doubled quotes, embedded newlines and CRLF", () => {
  const source = '\uFEFFid,review,note\r\n1,"物流很快,但是电池没电","他说""还行"""\r\n2,"第一行\n第二行",普通\r\n';
  const { header, rows } = tableFromCsv(source);
  assert.deepEqual(header, ["id", "review", "note"]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].review, "物流很快,但是电池没电");
  assert.equal(rows[0].note, '他说"还行"');
  assert.equal(rows[1].review, "第一行\n第二行");
});

test("CSV writer round-trips commas, quotes and newlines", () => {
  const header = ["id", "text"];
  const rows = [["1", 'a,b "c"\nnext'], ["2", "普通"]];
  const encoded = stringifyCsv(header, rows);
  assert.equal(encoded.charCodeAt(0), 0xfeff);
  const { header: decodedHeader, rows: decodedRows } = tableFromCsv(encoded);
  assert.deepEqual(decodedHeader, header);
  assert.deepEqual(decodedRows.map((row) => [row.id, row.text]), rows);
});

test("malformed CSV raises a clear error", () => {
  assert.throws(() => parseCsv('a,b\n"unterminated'), /not closed/);
  assert.throws(() => tableFromCsv('a,b\n1,2,3'), /has 3 field/);
});

test("classification schema validates labels and tolerates an outer JSON fence", () => {
  const allowed = ["物流", "质量", "其他"];
  const result = parseClassification('```json\n{"sentiment":"mixed","topics":["物流","质量","物流"],"urgent":false}\n```', allowed);
  assert.deepEqual(result, { sentiment: "mixed", topics: ["物流", "质量"], urgent: false });
  assert.throws(() => parseClassification('{"sentiment":"mixed","topics":["物流"],"urgent":"no"}', allowed), FormatError);
  assert.throws(() => parseClassification('{"sentiment":"mixed","topics":["不在列表"],"urgent":false}', allowed), FormatError);
  assert.throws(() => parseClassification('{"sentiment":"happy","topics":["物流"],"urgent":false}', allowed), FormatError);
  assert.throws(() => parseClassification("不是 JSON", allowed), FormatError);
});
