import test from "node:test";
import assert from "node:assert/strict";
import { detectChange, documentCapture } from "../src/server/changes/detect";
import { contentFingerprint, hash } from "../src/server/changes/normalize";
import { replacementEvidence } from "../src/server/changes/archive";
import {
  parsePublishedHistory,
  parseDetail,
} from "../src/server/connectors/ema/parser";
import { monitoringSummary } from "../src/server/monitoring/summary";
import { focusDue, nextMonitor } from "../src/server/monitoring/policy";
const family =
  "https://www.ema.europa.eu/en/scientific-guidelines/quality-example";
function capture(text: string, url: string, number: string) {
  return {
    title_original: "Biosimilar quality guideline",
    document_number: number,
    content_text: text,
    source_metadata: {
      bioreg_document_capture: {
        source_url: url,
        family_url: family,
        sha256: hash(text),
        text_sha256: contentFingerprint(text),
        extractor: "test-pages-v1",
        complete: true,
        pages: [{ page: 1, text }],
        total_pages: 1,
        captured_at: "2026-12-06",
        supersedes: [] as {
          url: string;
          evidence_url: string;
          quote: string;
        }[],
      },
    },
  };
}
test("first metadata and body capture never becomes a high-priority revision", () => {
  const before = {
    title_original: "Quality guideline",
    status: "UNKNOWN",
    effective_date: null,
    content_text: "",
  };
  const after = {
    ...before,
    status: "EFFECTIVE",
    effective_date: "2005-07-31",
    document_number: "A-2004",
    content_text: "Archived official text.",
  };
  const d = detectChange(before, after);
  assert.equal(d.category, "INFORMATION_ENRICHMENT");
  assert.equal(d.severity, "LOW");
  assert.deepEqual(d.sections, []);
});
test("complete official editions with replacement statement yield page-cited differences", () => {
  const old = capture(
    "Use a validated method.",
    "https://www.ema.europa.eu/en/documents/old.pdf",
    "OLD-1",
  );
  const quote = "This guideline replaces the previous guideline (OLD-1).";
  const next = capture(
    quote + "\n\nUse two validated methods.",
    "https://www.ema.europa.eu/en/documents/new.pdf",
    "NEW-2",
  );
  next.source_metadata.bioreg_document_capture.supersedes = [
    {
      url: old.source_metadata.bioreg_document_capture.source_url,
      evidence_url: next.source_metadata.bioreg_document_capture.source_url,
      quote,
    },
  ];
  const d = detectChange(old, next);
  assert.equal(d.category, "OFFICIAL_REVISION");
  assert.equal(d.severity, "MEDIUM");
  assert.ok(d.sections.length);
  assert.ok(d.sections.some((s) => s.new_pages?.includes(1)));
  assert.equal(replacementEvidence(quote, "OLD-1"), quote);
  next.source_metadata.bioreg_document_capture.supersedes = [];
  assert.equal(detectChange(old, next).category, "CAPTURE_DIFFERENCE");
  next.source_metadata.bioreg_document_capture.extractor = "different-range";
  assert.deepEqual(detectChange(old, next).sections, []);
  assert.equal(detectChange(old, old).category, "NO_CHANGE");
  next.source_metadata.bioreg_document_capture.total_pages = 2;
  assert.equal(documentCapture(next), null);
});
test("EMA file cards use case-insensitive div and small metadata rows; only published editions indexed", () => {
  const card = (title: string, status: string) =>
    `<div class="bcl-file"><h5 class="file-title">${title}</h5><div class="file-metadata"><div class="file-metadata-row">${status}</div><div class="file-metadata-row"><b class="label">Reference number:</b><span class="value">EMA/123/2004</span></div><div class="file-metadata-row"><b class="label">Legal effective date:</b><span class="value">01/12/2014</span></div></div><small class="metadata-row"><b class="label">First published:</b><span class="value">03/06/2014</span></small><a href="/en/documents/example.pdf">Download</a></div>`;
  const html = `<div class="paragraph--type--ema-documents"><h2>Document history - First version</h2>${card("Guideline on biosimilar quality", "Adopted")}${card("Draft guideline on biosimilar quality", "Draft: consultation closed")}</div>`;
  const doc = parseDetail(
    html,
    family,
    { url: family, title: "", context: "" },
    family,
  );
  assert.equal(doc.documentNumber, "EMA/123/2004");
  assert.equal(doc.effectiveDate, "01/12/2014");
  assert.equal(parsePublishedHistory(html, family).length, 1);
});
test("focus failure retries after six hours, successful check after 24h, overdue is visible", () => {
  const now = new Date("2026-12-06T12:00:00Z");
  const ok = nextMonitor(null, true, null, now),
    bad = nextMonitor(ok, false, "PDF HTTP 403", now);
  assert.equal(
    focusDue({ bioreg_monitor: ok }, new Date(+now + 23 * 3600000)),
    false,
  );
  assert.equal(
    focusDue({ bioreg_monitor: bad }, new Date(+now + 6 * 3600000)),
    true,
  );
  assert.equal(bad.last_success, ok.last_success);
  const s = monitoringSummary(
    [
      {
        code: "EMA",
        enabled: true,
        last_status: "HEALTHY",
        last_sync_at: "2026-11-01",
        sync_frequency: 168,
      },
    ],
    [
      {
        id: "test",
        regulator: "EMA",
        title_original: "Biosimilar quality guideline",
        source_metadata: {},
      },
    ],
    now,
  );
  assert.equal(s.overdue, 1);
  assert.deepEqual(s.staleSources, ["EMA"]);
  assert.notEqual(s.label, "LIVE");
});
