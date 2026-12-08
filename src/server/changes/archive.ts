import type { Db } from "../db";
import { fingerprints, detectChange, documentCapture } from "./detect";
import { normalizedText, normalizedUrl } from "./normalize";
import { parsePublishedHistory } from "../connectors/ema/parser";
import { date } from "../connectors/shared/normalizer";
import {
  capturePdf,
  type PdfCapture,
} from "../connectors/shared/document-capture";

export function replacementEvidence(text: string, number: string) {
  // The old official reference must occur in the same replacement statement.
  return (
    normalizedText(text)
      .split(/(?<=[.!?])\s+/)
      .find(
        (s) => /\b(?:replaces|supersedes)\b/i.test(s) && s.includes(number),
      ) || null
  );
}
export async function archiveEmaHistory(
  db: Db,
  regulationId: string,
  family: string,
  html: string,
  captureDocument: PdfCapture = capturePdf,
) {
  const editions = parsePublishedHistory(html, family);
  const records: Record<string, unknown>[] = [];
  for (const edition of editions) {
    const pdf = edition.attachments.find((u) => /\.pdf(?:\?|$)/i.test(u))!;
    const { capture, text } = await captureDocument(
      pdf,
      family,
      edition.documentNumber,
    );
    records.push({
      title_original: edition.title,
      document_number: edition.documentNumber,
      document_type: "GUIDELINE",
      status: "FINAL",
      publication_date: date(edition.date, "EMA", [])?.toISOString() || null,
      effective_date:
        date(edition.effectiveDate, "EMA", [])?.toISOString() || null,
      official_url: family,
      canonical_url: family,
      pdf_url: pdf,
      content_text: text,
      official_summary: null,
      source_metadata: {
        ...edition.metadata,
        file_content_hash: capture.sha256,
        bioreg_document_capture: capture,
      },
    });
  }
  for (const next of records) {
    const capture = documentCapture(next)!;
    capture.supersedes = records.flatMap((old) => {
      if (old === next) return [];
      const quote = replacementEvidence(
        String(next.content_text),
        String(old.document_number),
      );
      return quote
        ? [
            {
              url: String(old.pdf_url),
              evidence_url: capture.source_url,
              quote,
            },
          ]
        : [];
    });
  }
  let added = 0;
  // Re-use immutable versions, but never create a present-day change event for a historical upload.
  for (const record of records) {
    const capture = documentCapture(record)!;
    const key = "archive:" + capture.sha256;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${regulationId}))::text`;
      if (
        await tx.regulationVersion.findFirst({
          where: { regulation_id: regulationId, version_name: key },
        })
      )
        return;
      await tx.regulationVersion.create({
        data: {
          regulation_id: regulationId,
          version_name: key,
          document_url: family,
          pdf_url: capture.source_url,
          status: "FINAL",
          publication_date: record.publication_date
            ? new Date(String(record.publication_date))
            : null,
          ...fingerprints(record),
          content_snapshot: JSON.stringify(record),
          change_detected: "补存官方历史文件，用于版本核对；不是今日法规变化。",
        },
      });
      added++;
    });
  }
  return {
    added,
    editions: records.length,
    verified_pairs: officialComparisons(
      records.map((r, i) => ({
        id: String(i),
        content_snapshot: JSON.stringify(r),
      })),
    ).length,
  };
}

export function officialComparisons(
  versions: { id: string; content_snapshot?: string | null }[],
) {
  const parsed = versions.flatMap((v) => {
    try {
      const record = JSON.parse(v.content_snapshot || "");
      const capture = documentCapture(record);
      return capture ? [{ id: v.id, record, capture }] : [];
    } catch {
      return [];
    }
  });
  const seen = new Set<string>();
  return parsed.flatMap((next) =>
    parsed.flatMap((old) => {
      if (
        old.id === next.id ||
        !next.capture.supersedes?.some(
          (r) => normalizedUrl(r.url) === normalizedUrl(old.capture.source_url),
        )
      )
        return [];
      const key = old.capture.sha256 + next.capture.sha256;
      if (seen.has(key)) return [];
      const diff = detectChange(old.record, next.record);
      if (diff.category !== "OFFICIAL_REVISION") return [];
      seen.add(key);
      return [
        {
          from: old.id,
          to: next.id,
          oldNumber: String(old.record.document_number),
          newNumber: String(next.record.document_number),
          oldUrl: old.capture.source_url,
          newUrl: next.capture.source_url,
          oldDate: old.record.publication_date as string | null,
          newDate: next.record.publication_date as string | null,
          evidence: next.capture.supersedes!.find(
            (r) =>
              normalizedUrl(r.url) === normalizedUrl(old.capture.source_url),
          )!.quote,
          sections: diff.sections,
          reason: diff.reason!,
        },
      ];
    }),
  );
}
