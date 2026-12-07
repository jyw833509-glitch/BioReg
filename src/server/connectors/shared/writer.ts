import { detectChange, fingerprints } from "../../changes/detect";
import { assertOfficialContent, normalizedUrl } from "../../changes/normalize";
import type { Prisma } from "../../../generated/prisma/client";
import type { Db } from "../../db";
import type { OfficialRecord } from "./types";
import { retainTitleProvenance } from "../../enrichment/title-quality";
import { retainVerifiedFields } from "../../enrichment/retain-fields";
import { assessmentData } from "../../changes/assessment";
export function verifiedMetadataOnly(data: OfficialRecord) {
  if (!data.official_url || data.source_metadata?.metadata_verified !== true)
    return false;
  try {
    const url = new URL(data.official_url);
    if (url.protocol !== "https:" || url.username || url.password || url.port)
      return false;
    return (
      (data.regulator === "FDA" &&
        data.source_metadata.capture_scope === "official_guidance_metadata" &&
        ["www.fda.gov", "fda.gov"].includes(url.hostname) &&
        /^\/regulatory-information\/search-fda-guidance-documents\/[^/]+$/.test(
          url.pathname,
        )) ||
      (data.regulator === "EMA" &&
        ["official_guideline_metadata", "official_catalog_index"].includes(
          String(data.source_metadata.capture_scope),
        ) &&
        ["www.ema.europa.eu", "ema.europa.eu"].includes(url.hostname) &&
        /^\/en\/scientific-guidelines\/[^/]+\/?$/.test(url.pathname))
    );
  } catch {
    return false;
  }
}
export function identity(
  sourceId: string,
  data: OfficialRecord,
): Prisma.RegulationWhereInput {
  const OR: Prisma.RegulationWhereInput[] = [
    { canonical_url: data.canonical_url },
  ];
  if (data.document_number) OR.push({ document_number: data.document_number });
  // Title/date fallback only merges legacy rows without stronger identities.
  if (data.publication_date)
    OR.push({
      canonical_url: null,
      document_number: null,
      title_original: data.title_original,
      publication_date: data.publication_date,
    });
  return { source_id: sourceId, is_mock: false, OR };
}
export async function writeRecord(
  db: Db,
  sourceId: string,
  data: OfficialRecord,
  dryRun = false,
) {
  data = { ...data, canonical_url: normalizedUrl(data.canonical_url) };
  assertOfficialContent(
    data.title_original,
    data.content_text ||
      data.official_summary ||
      // A parser-verified specific official document page is sufficient evidence.
      // Keep the stored body empty; do not fabricate a summary or claim PDF capture.
      (verifiedMetadataOnly(data) ? data.title_original : "") ||
      (data.attachment_urls?.length &&
      ((data.regulator === "CDE" &&
        data.source_metadata?.professional_category) ||
        (data.regulator === "PMDA" && data.source_metadata?.listing_text) ||
        (data.regulator === "ICH" &&
          (data.source_metadata?.guideline_code ||
            data.source_metadata?.parent_guideline_code)))
        ? data.title_original
        : ""),
  );
  async function apply(tx: Prisma.TransactionClient) {
    const matches = await tx.regulation.findMany({
      where: identity(sourceId, data),
      take: 2,
    });
    if (matches.length > 1)
      throw new Error(
        "Conflicting source document identities; manual review required",
      );
    const existing = matches[0];
    // A live catalog proves existence, not changes to a previously captured detail.
    // Never erase richer facts or manufacture a version from a restricted detail fetch.
    if (
      existing &&
      data.source_metadata?.capture_scope === "official_catalog_index"
    ) {
      if (!dryRun && data.source_metadata.bioreg_monitor)
        await tx.regulation.update({
          where: { id: existing.id },
          data: {
            updated_at: existing.updated_at,
            source_metadata: {
              ...(existing.source_metadata as Prisma.InputJsonObject),
              bioreg_monitor: data.source_metadata.bioreg_monitor,
            },
          },
        });
      return "existing";
    }
    if (existing) data = retainVerifiedFields(existing, data) as OfficialRecord;
    if (existing) {
      const metadata = existing.source_metadata as Record<string, unknown>;
      // A failed PDF fetch or a metadata-only recheck must not erase archived text.
      if (
        metadata.bioreg_document_capture &&
        !data.source_metadata?.bioreg_document_capture
      ) {
        data = {
          ...data,
          content_text: existing.content_text,
          source_metadata: {
            ...data.source_metadata,
            bioreg_document_capture:
              metadata.bioreg_document_capture as Prisma.InputJsonValue,
            full_text_captured: metadata.full_text_captured === true,
            file_content_hash:
              metadata.file_content_hash as Prisma.InputJsonValue,
          },
        };
      }
      if (!data.source_metadata?.bioreg_monitor && metadata.bioreg_monitor)
        data.source_metadata = {
          ...data.source_metadata,
          bioreg_monitor: metadata.bioreg_monitor as Prisma.InputJsonValue,
        };
    }
    // Translation is derived data; preserve it when an unchanged official title is re-synced.
    if (existing?.title_original === data.title_original && !data.title_zh)
      data = { ...data, title_zh: existing.title_zh };
    if (existing)
      data = {
        ...data,
        source_metadata: retainTitleProvenance(
          data.title_original,
          existing.source_metadata as Record<string, unknown>,
          data.source_metadata || {},
        ) as Prisma.InputJsonObject,
      };
    const change = detectChange(existing || null, data);
    const summaryProof = (
      existing?.source_metadata as Record<string, unknown> | null
    )?.bioreg_summary_translation;
    if (summaryProof)
      data.source_metadata = {
        ...data.source_metadata,
        bioreg_summary_translation: summaryProof as Prisma.InputJsonValue,
      };
    const outcome = !existing
      ? "new"
      : change.change_types.length
        ? "updated"
        : "existing";
    if (dryRun) return outcome;
    const now = new Date();
    if (outcome === "existing") {
      await tx.regulation.update({
        where: { id: existing.id },
        data: {
          last_checked_at: now,
          updated_at: existing.updated_at,
          categories: data.categories,
          subcategories: data.subcategories,
          product_types: data.product_types,
          development_stages: data.development_stages,
          affected_departments: data.affected_departments,
          source_metadata: data.source_metadata,
        },
      });
      return outcome;
    }
    let previous = existing
      ? await tx.regulationVersion.findFirst({
          where: {
            regulation_id: existing.id,
            NOT: { version_name: { startsWith: "archive:" } },
          },
          orderBy: [{ detected_at: "desc" }, { created_at: "desc" }],
        })
      : null;
    // Legacy rows without a snapshot must be preserved before overwriting current fields.
    if (existing && !previous) {
      previous = await tx.regulationVersion.create({
        data: {
          regulation_id: existing.id,
          version_name: "1",
          document_url: existing.official_url,
          pdf_url: existing.pdf_url,
          publication_date: existing.publication_date,
          status: existing.status,
          content_hash: existing.content_hash,
          source_hash: existing.source_hash,
          content_snapshot: JSON.stringify(existing),
          detected_at: existing.first_detected_at,
          change_detected: "Baseline preserved before Phase 6 change detection",
        },
      });
    }
    const version = existing
      ? String(
          (await tx.regulationVersion.count({
            where: {
              regulation_id: existing.id,
              NOT: { version_name: { startsWith: "archive:" } },
            },
          })) + 1,
        )
      : "1";
    const row = existing
      ? await tx.regulation.update({
          where: { id: existing.id },
          data: {
            ...data,
            ...fingerprints(data),
            is_new: false,
            is_updated: true,
            last_checked_at: now,
            version,
            previous_version_id: previous?.id || null,
          },
        })
      : await tx.regulation.create({
          data: {
            ...data,
            ...fingerprints(data),
            source_id: sourceId,
            is_new: true,
            is_updated: false,
            first_detected_at: now,
            last_checked_at: now,
            version,
          },
        });
    const currentVersion = await tx.regulationVersion.create({
      data: {
        regulation_id: row.id,
        version_name: version,
        document_url: data.official_url,
        pdf_url: data.pdf_url,
        publication_date: data.publication_date,
        status: data.status,
        ...fingerprints(data),
        content_snapshot: JSON.stringify(data),
        previous_version_id: previous?.id || null,
        detected_at: now,
        change_detected: change.change_summary,
      },
    });
    const event = await tx.changeEvent.create({
      data: {
        regulation_id: row.id,
        previous_version_id: previous?.id || null,
        current_version_id: currentVersion.id,
        detected_at: now,
        change_types: change.change_types,
        changed_fields: JSON.parse(JSON.stringify(change.changed_fields)),
        sections: JSON.parse(JSON.stringify(change.sections)),
        change_summary: change.change_summary,
        severity: change.severity,
      },
    });
    await tx.changeAssessment.create({
      data: assessmentData(event.id, change),
    });
    return outcome;
  }
  if (dryRun) return apply(db);
  return db.$transaction(async (tx) => {
    // Serialize this source's identity decisions, including concurrent CLI runs.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${sourceId}))::text`;
    return apply(tx);
  });
}
