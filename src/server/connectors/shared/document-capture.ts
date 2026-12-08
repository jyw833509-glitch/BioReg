import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { contentFingerprint } from "../../changes/normalize";
import { normalizedText } from "../../changes/normalize";
import type { DocumentCapture } from "../../changes/detect";
import type { OfficialRecord } from "./types";
import { officialUrl } from "./url";
import { OfficialClient, type PdfClient } from "./client";
const execute = promisify(execFile);
const publicPdfClient = () =>
  new OfficialClient(
    (url, base) =>
      officialUrl(url, base || url, [
        "www.ema.europa.eu",
        "ema.europa.eu",
        "www.fda.gov",
        "fda.gov",
      ]),
    1500,
  );
export type PdfCapture = typeof capturePdf;
export function createPdfCaptureSession(
  client: PdfClient = publicPdfClient(),
  capture: PdfCapture = capturePdf,
): PdfCapture {
  // Only reuse bytes within this source run, never treat a persisted cache as a fresh check.
  const pending = new Map<string, ReturnType<PdfCapture>>();
  const limitedHosts = new Set<string>();
  const lastRequest = new Map<string, number>();
  return async (url, family, number) => {
    const key = JSON.stringify([url, family, number]);
    if (!pending.has(key)) {
      const run = async () => {
        const host = new URL(url).hostname;
        if (limitedHosts.has(host))
          throw new Error(
            "Official PDF host HTTP 429; remaining downloads deferred",
          );
        await new Promise((resolve) =>
          setTimeout(
            resolve,
            Math.max(0, 3000 - (Date.now() - (lastRequest.get(host) || 0))),
          ),
        );
        lastRequest.set(host, Date.now());
        try {
          return await capture(url, family, number, client);
        } catch (error) {
          if (/HTTP[_ ]429/.test(String(error))) limitedHosts.add(host);
          throw error;
        }
      };
      pending.set(key, run());
    }
    // Replacement evidence belongs to the caller's version, not to the shared download.
    return structuredClone(await pending.get(key)!);
  };
}
export async function capturePdf(
  url: string,
  family: string,
  number?: string | null,
  client: PdfClient = publicPdfClient(),
): Promise<{ capture: DocumentCapture; text: string }> {
  officialUrl(url, family, [
    "www.ema.europa.eu",
    "ema.europa.eu",
    "www.fda.gov",
    "fda.gov",
  ]);
  // Keep EMA's working public downloader. FDA's extensionless downloads require
  // the existing Node transport; the Python transport returned 404 in Actions.
  let args = ["scripts/capture-document.py", url];
  if (/^(?:www\.)?fda\.gov$/.test(new URL(url).hostname)) {
    const downloaded = await client.getPdf(url);
    officialUrl(downloaded.url, family, ["www.fda.gov", "fda.gov"]);
    const directory = ".data/official-field-evidence";
    const file = join(
      directory,
      createHash("sha256").update(downloaded.bytes).digest("hex") + ".pdf",
    );
    await mkdir(directory, { recursive: true });
    await writeFile(file, downloaded.bytes);
    args = ["scripts/capture-document.py", downloaded.url, "--file", file];
  }
  const { stdout } = await execute(
    process.env.BIOREG_PYTHON || "python",
    args,
    {
      windowsHide: true,
      timeout: 65000,
      maxBuffer: 12_000_000,
      encoding: "utf8",
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    },
  );
  const result = JSON.parse(stdout);
  if (result.outcome !== "captured_for_review" || result.kind !== "pdf")
    throw new Error(
      `Official PDF capture incomplete: ${result.reason || "not_pdf"}`,
    );
  if (!result.complete)
    throw new Error(
      `Official PDF has unextractable pages: ${(result.unextractable_pages || []).join(",")}; no full-text claim`,
    );
  const text = result.inspected_pages
    .map((p: { text: string }) => p.text)
    .join("\f");
  return {
    text,
    capture: {
      source_url: result.resolved_url || url,
      family_url: family,
      sha256: result.content_sha256,
      text_sha256: contentFingerprint(text),
      extractor: result.extractor,
      complete: true,
      total_pages: result.total_pages,
      pages: result.inspected_pages,
      captured_at: result.checked_at,
      official_number: number || undefined,
    },
  };
}
export async function captureRecord(
  data: OfficialRecord,
  previousMetadata?: unknown,
  capture: PdfCapture = capturePdf,
) {
  const url =
    data.pdf_url ||
    data.attachment_urls?.find((u) =>
      /\.pdf(?:\?|$)|\/media\/\d+\/download/i.test(u),
    );
  if (!url)
    throw new Error("Official PDF not identified; only page metadata checked");
  const { capture: document, text } = await capture(
    url,
    data.canonical_url,
    data.document_number,
  );
  const previous = (previousMetadata as Record<string, unknown> | undefined)
    ?.bioreg_document_capture as DocumentCapture | undefined;
  if (previous?.sha256 === document.sha256)
    document.supersedes = previous.supersedes;
  else if (previous?.official_number) {
    const quote = normalizedText(text)
      .split(/(?<=[.!?])\s+/)
      .find(
        (s) =>
          /\b(?:replaces|supersedes)\b/i.test(s) &&
          s.includes(previous.official_number!),
      );
    if (quote)
      document.supersedes = [
        { url: previous.source_url, evidence_url: document.source_url, quote },
      ];
  }
  return {
    ...data,
    content_text: text,
    source_metadata: {
      ...data.source_metadata,
      full_text_captured: true,
      file_content_hash: document.sha256,
      bioreg_document_capture: JSON.parse(JSON.stringify(document)),
    },
  };
}
