import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { contentFingerprint } from "../../changes/normalize";
import { normalizedText } from "../../changes/normalize";
import type { DocumentCapture } from "../../changes/detect";
import type { OfficialRecord } from "./types";
import { officialUrl } from "./url";
const execute = promisify(execFile);
export async function capturePdf(
  url: string,
  family: string,
  number?: string | null,
): Promise<{ capture: DocumentCapture; text: string }> {
  officialUrl(url, family, [
    "www.ema.europa.eu",
    "ema.europa.eu",
    "www.fda.gov",
    "fda.gov",
  ]);
  const { stdout } = await execute(
    process.env.BIOREG_PYTHON || "python",
    ["scripts/capture-document.py", url],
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
) {
  const url =
    data.pdf_url ||
    data.attachment_urls?.find((u) =>
      /\.pdf(?:\?|$)|\/media\/\d+\/download/i.test(u),
    );
  if (!url)
    throw new Error("Official PDF not identified; only page metadata checked");
  const { capture, text } = await capturePdf(
    url,
    data.canonical_url,
    data.document_number,
  );
  const previous = (previousMetadata as Record<string, unknown> | undefined)
    ?.bioreg_document_capture as DocumentCapture | undefined;
  if (previous?.sha256 === capture.sha256)
    capture.supersedes = previous.supersedes;
  else if (previous?.official_number) {
    const quote = normalizedText(text)
      .split(/(?<=[.!?])\s+/)
      .find(
        (s) =>
          /\b(?:replaces|supersedes)\b/i.test(s) &&
          s.includes(previous.official_number!),
      );
    if (quote)
      capture.supersedes = [
        { url: previous.source_url, evidence_url: capture.source_url, quote },
      ];
  }
  return {
    ...data,
    content_text: text,
    source_metadata: {
      ...data.source_metadata,
      full_text_captured: true,
      file_content_hash: capture.sha256,
      bioreg_document_capture: JSON.parse(JSON.stringify(capture)),
    },
  };
}
