import test from "node:test";
import assert from "node:assert/strict";
import { OfficialClient } from "../src/server/connectors/shared/client";
import {
  createPdfCaptureSession,
  type PdfCapture,
} from "../src/server/connectors/shared/document-capture";
import { officialUrl } from "../src/server/connectors/shared/url";
import { storedDocument } from "../src/server/connectors/shared/stored-document";
import { classifyFailure, healthFor } from "../src/server/scheduler/health";
import type { Regulation } from "../src/generated/prisma/client";

test("known PDF fallback keeps prior official facts and records the failed page without copying lifecycle fields", () => {
  const row = {
    id: "fixture",
    source_id: "source-fda",
    regulator: "FDA",
    is_mock: false,
    canonical_url:
      "https://www.fda.gov/regulatory-information/search-fda-guidance-documents/fixture",
    pdf_url: "https://www.fda.gov/media/1/download",
    title_original: "Therapeutic protein quality",
    title_zh: "治疗性蛋白质量",
    publication_date: new Date("2005-01-01"),
    version: "3",
    created_at: new Date(),
    updated_at: new Date(),
    source_metadata: {
      metadata_verified: true,
      bioreg_document_capture: { sha256: "a".repeat(64) },
    },
  } as unknown as Regulation;
  const next = storedDocument(row, "official source HTTP 401");
  assert.equal(next.title_original, row.title_original);
  assert.equal(next.publication_date, row.publication_date);
  for (const key of ["id", "source_id", "version", "created_at", "updated_at"])
    assert.equal(key in next, false);
  const page = next.source_metadata?.bioreg_page_check as Record<
    string,
    unknown
  >;
  assert.equal(page.status, "INCOMPLETE");
  assert.match(String(page.reason), /HTTP 401/);
  assert.equal(page.scope, "known_pdf_only_metadata_not_reverified");
  assert.throws(
    () =>
      storedDocument(
        { ...row, pdf_url: "https://untrusted.example/file.pdf" },
        "failed",
      ),
    /not an allowed official/,
  );
  assert.throws(
    () => storedDocument({ ...row, is_mock: true }, "failed"),
    /No previously indexed/,
  );
});

test("official access restrictions keep runtime limitation health even when known PDFs remain readable", () => {
  assert.equal(
    classifyFailure(["official source HTTP 401"]),
    "RUNTIME_SOURCE_LIMITATION",
  );
  assert.equal(
    classifyFailure(["Official PDF capture incomplete: HTTP_429"]),
    "RUNTIME_SOURCE_LIMITATION",
  );
  assert.equal(
    healthFor("PARTIAL_SUCCESS", ["official source HTTP 401"]),
    "DEGRADED",
  );
  assert.equal(healthFor("FAILED", ["official source HTTP 401"]), "DEGRADED");
});

test("PDF download supports extensionless official media links and rejects HTML impersonating a PDF", async (t) => {
  const request = t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      assert.match(
        String((init.headers as Record<string, string>).Accept),
        /application\/pdf/,
      );
      return new Response("%PDF-1.7 public file", {
        headers: { "Content-Type": "application/octet-stream" },
      });
    },
  );
  const client = new OfficialClient(
    (u) => officialUrl(u, u, ["www.fda.gov"]),
    0,
  );
  assert.equal(
    (
      await client.getPdf("https://www.fda.gov/media/159261/download")
    ).bytes.toString(),
    "%PDF-1.7 public file",
  );
  request.mock.mockImplementation(
    async () =>
      new Response("<h1>Login required</h1>", {
        headers: { "Content-Type": "application/pdf" },
      }),
  );
  await assert.rejects(
    client.getPdf("https://www.fda.gov/media/1/download"),
    /HTML\/error response rejected/,
  );
  assert.equal(request.mock.callCount(), 2);
});

test("PDF redirects stay official and PDF rate limits defer subsequent HTML requests", async (t) => {
  const request = t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(null, {
        status: 302,
        headers: { Location: "https://untrusted.example/file.pdf" },
      }),
  );
  const client = new OfficialClient(
    (u, base) => officialUrl(u, base || u, ["www.ema.europa.eu"]),
    0,
    1000,
    0,
  );
  await assert.rejects(
    client.getPdf("https://www.ema.europa.eu/file.pdf"),
    /not an allowed official/,
  );
  request.mock.mockImplementation(
    async () =>
      new Response(null, { status: 429, headers: { "Retry-After": "60" } }),
  );
  await assert.rejects(
    client.getPdf("https://www.ema.europa.eu/file.pdf"),
    /HTTP 429/,
  );
  await assert.rejects(
    client.get("https://www.ema.europa.eu/guideline"),
    /cooldown/,
  );
  assert.equal(request.mock.callCount(), 2);
});

test("one source run reuses PDF extraction without sharing mutable version evidence or stale cross-run cache", async () => {
  let calls = 0;
  const capture: PdfCapture = async (url, family) => {
    calls++;
    return {
      text: "official text",
      capture: {
        source_url: url,
        family_url: family,
        sha256: "a".repeat(64),
        text_sha256: "b".repeat(64),
        extractor: "test",
        complete: true,
        total_pages: 1,
        pages: [{ page: 1, text: "official text" }],
        captured_at: "2026-12-08",
      },
    };
  };
  const session = createPdfCaptureSession(undefined, capture);
  const first = await session(
    "https://www.ema.europa.eu/file.pdf",
    "https://www.ema.europa.eu/family",
  );
  first.capture.supersedes = [
    { url: "old", evidence_url: "new", quote: "replaces old" },
  ];
  const second = await session(
    "https://www.ema.europa.eu/file.pdf",
    "https://www.ema.europa.eu/family",
  );
  assert.equal(second.capture.supersedes, undefined);
  assert.equal(calls, 1);
  await createPdfCaptureSession(undefined, capture)(
    "https://www.ema.europa.eu/file.pdf",
    "https://www.ema.europa.eu/family",
  );
  assert.equal(calls, 2);
});

test("HTTP 200 denial pages are rejected even without Content-Type and never retried", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () => {
    const response = new Response(
      "<html><head><title>Sorry - 97138931</title></head><body><h1>Access denied</h1></body></html>",
    );
    response.headers.delete("content-type");
    return response;
  });
  const client = new OfficialClient((u) => u, 0, 1000, 2);
  await assert.rejects(
    client.get("https://www.ema.europa.eu/example"),
    /Access denied.*HTTP 200/,
  );
  assert.equal(request.mock.callCount(), 1);
});

test("202 verification pages never become data or trigger repeated requests", async (t) => {
  const request = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response("<h1>Verification</h1>", { status: 202 }),
  );
  const client = new OfficialClient((u) => u, 0, 1000, 2);
  await assert.rejects(
    client.get("https://www.cde.org.cn/example"),
    /HTTP 202/,
  );
  assert.equal(request.mock.callCount(), 1);
});

test("Transient HTTP errors retry finitely with a timeout signal", async (t) => {
  let calls = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      assert.ok(init.signal);
      return ++calls === 1
        ? new Response("Unavailable", { status: 503 })
        : new Response("<h1>Guidance</h1>", {
            headers: { "Content-Type": "text/html" },
          });
    },
  );
  const client = new OfficialClient((u) => u, 0, 1000, 1);
  assert.match(
    (await client.get("https://www.fda.gov/example")).html,
    /Guidance/,
  );
  assert.equal(calls, 2);
});
