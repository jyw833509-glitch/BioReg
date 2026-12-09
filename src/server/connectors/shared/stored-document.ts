import type { Regulation, Prisma } from "../../../generated/prisma/client";
import type { OfficialRecord } from "./types";
import { officialUrl } from "./url";

/** Recheck an already verified PDF when its landing page is unavailable.
 * Stored metadata remains historical evidence; this does not discover a new document.
 */
export function storedDocument(
  row: Regulation,
  pageFailure: string,
): OfficialRecord {
  const hosts =
    row.regulator === "FDA"
      ? ["www.fda.gov", "fda.gov"]
      : row.regulator === "EMA"
        ? ["www.ema.europa.eu", "ema.europa.eu"]
        : [];
  if (row.is_mock || !row.canonical_url || !row.pdf_url)
    throw new Error("No previously indexed official PDF");
  officialUrl(row.pdf_url, row.canonical_url, hosts);
  officialUrl(row.canonical_url, row.canonical_url, hosts);
  // Explicit allow-list prevents copying lifecycle IDs, system versions or timestamps
  // into writeRecord's update/create payload.
  const fields = [
    "regulator",
    "title_original",
    "title_zh",
    "document_number",
    "document_type",
    "status",
    "publication_date",
    "publication_date_raw",
    "effective_date",
    "updated_date",
    "official_url",
    "canonical_url",
    "pdf_url",
    "official_summary",
    "content_text",
    "issuing_offices",
    "official_topics",
    "docket_number",
    "country_or_region",
    "source_page_url",
    "categories",
    "subcategories",
    "product_types",
    "development_stages",
    "affected_departments",
    "keywords",
    "is_mock",
    "content_hash",
    "source_hash",
    "attachment_urls",
  ] as const;
  const facts = Object.fromEntries(
    fields.map((key) => [key, row[key]]),
  ) as Pick<Regulation, (typeof fields)[number]>;
  return {
    ...facts,
    canonical_url: row.canonical_url,
    content_hash: row.content_hash || "",
    source_hash: row.source_hash || "",
    source_metadata: {
      ...(row.source_metadata as Prisma.InputJsonObject),
      bioreg_page_check: {
        status: "INCOMPLETE",
        checked_at: new Date().toISOString(),
        url: row.canonical_url,
        reason: pageFailure,
        scope: "known_pdf_only_metadata_not_reverified",
      },
    },
  };
}
