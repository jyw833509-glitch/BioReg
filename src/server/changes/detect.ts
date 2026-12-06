import {
  contentFingerprint,
  hash,
  normalizedText,
  normalizedUrl,
} from "./normalize";
export const CHANGE_TYPES = [
  "NEW_DOCUMENT",
  "INFORMATION_ENRICHED",
  "CAPTURE_DIFFERENCE",
  "OFFICIAL_REVISION",
  "METADATA_CHANGED",
  "TITLE_CHANGED",
  "STATUS_CHANGED",
  "DRAFT_TO_FINAL",
  "FINAL_TO_REVISED",
  "PUBLICATION_DATE_CHANGED",
  "EFFECTIVE_DATE_CHANGED",
  "PDF_CHANGED",
  "ATTACHMENT_CHANGED",
  "CONTENT_CHANGED",
  "SECTION_ADDED",
  "SECTION_REMOVED",
  "SECTION_MODIFIED",
  "DOCUMENT_WITHDRAWN",
  "DOCUMENT_SUPERSEDED",
  "UNKNOWN_CHANGE",
] as const;
export type ChangeType = (typeof CHANGE_TYPES)[number];
type Value = string | string[];
export type Snapshot = Record<string, Value>;
export interface FieldChange {
  field: string;
  old_value: Value;
  new_value: Value;
}
export interface SectionChange {
  section: string;
  kind: "Added" | "Removed" | "Modified";
  old_value: string;
  new_value: string;
  old_pages?: number[];
  new_pages?: number[];
  old_url?: string;
  new_url?: string;
}
export interface Detection {
  change_types: ChangeType[];
  changed_fields: FieldChange[];
  sections: SectionChange[];
  change_summary: string;
  severity: "LOW" | "MEDIUM" | "HIGH";
  category?: string;
  policy_version?: string;
  reason?: string;
}
const fields = [
  "title_original",
  "document_number",
  "document_type",
  "status",
  "publication_date",
  "effective_date",
  "updated_date",
  "official_url",
  "pdf_url",
  "attachment_urls",
  "issuing_offices",
  "official_topics",
  "docket_number",
  "official_summary",
  "content_text",
];
export function snapshot(input: object): Snapshot {
  const r = input as Record<string, unknown>;
  const out: Snapshot = {};
  for (const key of fields) {
    const v =
      r[key] ??
      (["attachment_urls", "issuing_offices", "official_topics"].includes(key)
        ? []
        : "");
    out[key] = Array.isArray(v)
      ? [
          ...new Set(
            v.map((x) =>
              key === "attachment_urls" ? normalizedUrl(x) : normalizedText(x),
            ),
          ),
        ].sort()
      : v instanceof Date
        ? v.toISOString().slice(0, 10)
        : key.endsWith("_date") &&
            typeof v === "string" &&
            /^\d{4}-\d{2}-\d{2}/.test(v)
          ? v.slice(0, 10)
          : key.endsWith("_url")
            ? normalizedUrl(v)
            : normalizedText(v);
  }
  // File hashes are trusted only when an adapter explicitly supplies a downloaded-file hash.
  const metadata = r.source_metadata as Record<string, unknown> | undefined;
  out.file_content_hash =
    typeof metadata?.file_content_hash === "string"
      ? metadata.file_content_hash
      : "";
  return out;
}
export function fingerprints(input: object) {
  const s = snapshot(input);
  return {
    content_hash: contentFingerprint(s.content_text),
    source_hash: hash(
      JSON.stringify({
        ...s,
        content_text: contentFingerprint(s.content_text),
        official_summary: contentFingerprint(s.official_summary),
      }),
    ),
  };
}
function paragraphs(text: string) {
  const p = normalizedText(text).split("\n\n").filter(Boolean);
  return p.length > 400 ? [...p.slice(0, 399), p.slice(399).join("\n\n")] : p;
}
export function sectionDiff(oldText: string, newText: string): SectionChange[] {
  if (contentFingerprint(oldText) === contentFingerprint(newText)) return [];
  const a = paragraphs(oldText),
    b = paragraphs(newText);
  const dp = Array.from(
    { length: a.length + 1 },
    () => new Uint16Array(b.length + 1),
  );
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      dp[i][j] =
        a[i] === b[j]
          ? 1 + dp[i + 1][j + 1]
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const result: SectionChange[] = [];
  let i = 0,
    j = 0,
    removed: string[] = [],
    added: string[] = [];
  const flush = () => {
    for (let k = 0; k < Math.max(removed.length, added.length); k++) {
      const old = removed[k] || "",
        next = added[k] || "";
      result.push({
        section: (next || old).split(/[.!?。]/)[0].slice(0, 100) || "Paragraph",
        kind: old && next ? "Modified" : old ? "Removed" : "Added",
        old_value: old,
        new_value: next,
      });
    }
    removed = [];
    added = [];
  };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      flush();
      i++;
      j++;
    } else if (j < b.length && (i === a.length || dp[i][j + 1] > dp[i + 1][j]))
      added.push(b[j++]);
    else removed.push(a[i++]);
  }
  flush();
  return result;
}
function detectCaptureDifference(
  previous: object | null,
  current: object,
): Detection {
  const next = snapshot(current);
  if (!previous)
    return {
      change_types: ["NEW_DOCUMENT"],
      changed_fields: [],
      sections: [],
      change_summary: "New official document discovered by BioReg.",
      severity: "LOW",
    };
  const old = snapshot(previous);
  const changed_fields: FieldChange[] = [];
  for (const field of Object.keys(next)) {
    const equal =
      field === "content_text" || field === "official_summary"
        ? contentFingerprint(old[field]) === contentFingerprint(next[field])
        : JSON.stringify(old[field]) === JSON.stringify(next[field]);
    if (!equal)
      changed_fields.push({
        field,
        old_value: old[field],
        new_value: next[field],
      });
  }
  const types = new Set<ChangeType>();
  const mapping: Record<string, ChangeType> = {
    title_original: "TITLE_CHANGED",
    status: "STATUS_CHANGED",
    publication_date: "PUBLICATION_DATE_CHANGED",
    effective_date: "EFFECTIVE_DATE_CHANGED",
    pdf_url: "PDF_CHANGED",
    attachment_urls: "ATTACHMENT_CHANGED",
    content_text: "CONTENT_CHANGED",
    file_content_hash: "CONTENT_CHANGED",
  };
  for (const f of changed_fields)
    types.add(mapping[f.field] || "METADATA_CHANGED");
  if (old.status !== next.status) {
    if (
      ["DRAFT", "UNDER_CONSULTATION"].includes(String(old.status)) &&
      ["FINAL", "EFFECTIVE"].includes(String(next.status))
    )
      types.add("DRAFT_TO_FINAL");
    if (
      ["FINAL", "EFFECTIVE"].includes(String(old.status)) &&
      next.status === "REVISED"
    )
      types.add("FINAL_TO_REVISED");
    if (next.status === "WITHDRAWN") types.add("DOCUMENT_WITHDRAWN");
    if (next.status === "SUPERSEDED") types.add("DOCUMENT_SUPERSEDED");
  }
  const sections = sectionDiff(
    String(old.content_text),
    String(next.content_text),
  );
  for (const s of sections)
    types.add(
      s.kind === "Added"
        ? "SECTION_ADDED"
        : s.kind === "Removed"
          ? "SECTION_REMOVED"
          : "SECTION_MODIFIED",
    );
  const high = [
    "DRAFT_TO_FINAL",
    "FINAL_TO_REVISED",
    "DOCUMENT_WITHDRAWN",
    "DOCUMENT_SUPERSEDED",
    "EFFECTIVE_DATE_CHANGED",
  ];
  const severity = high.some((t) => types.has(t as ChangeType))
    ? "HIGH"
    : [
          "CONTENT_CHANGED",
          "SECTION_ADDED",
          "SECTION_REMOVED",
          "SECTION_MODIFIED",
          "PDF_CHANGED",
          "ATTACHMENT_CHANGED",
        ].some((t) => types.has(t as ChangeType))
      ? "MEDIUM"
      : "LOW";
  const descriptions = changed_fields
    .filter((f) => f.field !== "content_text")
    .map(
      (f) =>
        `${f.field} changed from ${JSON.stringify(f.old_value)} to ${JSON.stringify(f.new_value)}.`,
    );
  descriptions.push(
    ...sections.map(
      (s) => `Section/paragraph “${s.section}” was ${s.kind.toLowerCase()}.`,
    ),
  );
  return {
    change_types: [...types],
    changed_fields,
    sections,
    change_summary:
      descriptions.join(" ") ||
      (types.size ? "Official content hash changed." : ""),
    severity,
  };
}

export const CHANGE_POLICY = "evidence-v2-20261129";
export interface DocumentCapture {
  source_url: string;
  family_url: string;
  sha256: string;
  text_sha256: string;
  extractor: string;
  complete: boolean;
  pages: { page: number; text: string }[];
  total_pages: number;
  captured_at: string;
  official_number?: string;
  supersedes?: { url: string; evidence_url: string; quote: string }[];
}
export function documentCapture(record: object): DocumentCapture | null {
  const row = record as Record<string, unknown>;
  const metadata = row.source_metadata as Record<string, unknown> | undefined;
  const capture = metadata?.bioreg_document_capture as
    DocumentCapture | undefined;
  if (
    !capture ||
    !capture.complete ||
    !Array.isArray(capture.pages) ||
    !capture.total_pages ||
    capture.pages.length !== capture.total_pages ||
    capture.pages.some((p, i) => p.page !== i + 1 || !p.text.trim()) ||
    !/^[a-f0-9]{64}$/.test(capture.sha256 || "") ||
    capture.text_sha256 !== contentFingerprint(String(row.content_text || ""))
  )
    return null;
  try {
    for (const url of [capture.source_url, capture.family_url]) {
      const parsed = new URL(url);
      if (
        parsed.protocol !== "https:" ||
        parsed.username ||
        parsed.password ||
        ![
          "www.ema.europa.eu",
          "ema.europa.eu",
          "www.fda.gov",
          "fda.gov",
        ].includes(parsed.hostname)
      )
        return null;
    }
  } catch {
    return null;
  }
  return capture;
}
const empty = (v: Value) =>
  !v ||
  (Array.isArray(v) && v.length === 0) ||
  ["UNKNOWN", "OTHER"].includes(String(v));

/** A captured value changing is not evidence that a regulatory requirement changed. */
export function detectChange(
  previous: object | null,
  current: object,
): Detection {
  const raw = detectCaptureDifference(previous, current);
  const base = { ...raw, policy_version: CHANGE_POLICY };
  if (!previous)
    return {
      ...base,
      category: "NEW_DOCUMENT",
      reason: "首次收录，不代表新发布或新修订。",
    };
  if (!raw.change_types.length)
    return {
      ...base,
      category: "NO_CHANGE",
      reason: "本次取得的可比资料未发现差异。",
    };
  const before = documentCapture(previous),
    after = documentCapture(current);
  const comparable =
    before &&
    after &&
    normalizedUrl(before.family_url) === normalizedUrl(after.family_url) &&
    before.extractor === after.extractor;
  const relation =
    comparable &&
    after.supersedes?.find(
      (r) =>
        normalizedUrl(r.url) === normalizedUrl(before.source_url) &&
        normalizedUrl(r.evidence_url) === normalizedUrl(after.source_url) &&
        r.quote.length >= 20 &&
        normalizedText(
          String((current as Record<string, unknown>).content_text),
        ).includes(normalizedText(r.quote)),
    );
  if (
    comparable &&
    before.sha256 !== after.sha256 &&
    relation &&
    raw.sections.length
  ) {
    return {
      ...base,
      category: "OFFICIAL_REVISION",
      change_types: ["OFFICIAL_REVISION", ...raw.change_types],
      sections: locatedDiff(before, after),
      severity: "MEDIUM",
      reason:
        "官方新文件载明替代关系，已取得两个版本的可提取全文。条款文字差异仍需结合适用范围评估。",
      change_summary:
        "已核实官方版本替代关系及文本差异；不自动推导必须修改工艺或申报。",
    };
  }
  const fields = raw.changed_fields;
  const changedExisting = fields.filter(
    (f) =>
      !empty(f.old_value) &&
      !["title_original", "updated_date", "official_topics"].includes(f.field),
  );
  const firstBody = fields.some(
    (f) => f.field === "content_text" && empty(f.old_value),
  );
  const metadataOnlyBaseline =
    !before &&
    (firstBody || !!after) &&
    changedExisting.every((f) =>
      ["content_text", "official_summary", "file_content_hash"].includes(
        f.field,
      ),
    );
  const enriched =
    fields.some((f) => empty(f.old_value) && !empty(f.new_value)) &&
    (!changedExisting.length || metadataOnlyBaseline);
  if (enriched)
    return {
      ...base,
      category: "INFORMATION_ENRICHMENT",
      change_types: ["INFORMATION_ENRICHED"],
      sections: [],
      severity: "LOW",
      reason:
        "补齐此前缺失的资料或首次建立正文基线，不能据此确认官方法规发生修订。",
      change_summary: "资料补齐／正文基线建立；不计为已核实的法规修订。",
    };
  return {
    ...base,
    category: "CAPTURE_DIFFERENCE",
    change_types: ["CAPTURE_DIFFERENCE"],
    sections: comparable ? raw.sections : [],
    severity: "LOW",
    reason:
      !before || !after
        ? "缺少两个具有一致解析范围的官方正文版本，不能确认实质修订。"
        : !comparable
          ? "采集范围或解析器发生变化，需复核。"
          : "已发现采集差异，但缺少官方版本替代证据，需复核。",
    change_summary: "采集资料存在差异，尚未核实为官方修订。",
  };
}

/** Compare full extracted pages; positions refer to physical PDF pages, not printed pagination. */
export function locatedDiff(
  before: DocumentCapture,
  after: DocumentCapture,
): SectionChange[] {
  const locate = (value: string, capture: DocumentCapture) => {
    const target = normalizedText(value).replace(/\s+/g, " ");
    return capture.pages
      .filter((p) => {
        const page = normalizedText(p.text).replace(/\s+/g, " ");
        return target && (page.includes(target) || target.includes(page));
      })
      .map((p) => p.page);
  };
  return sectionDiff(
    before.pages.map((p) => p.text).join("\n\n"),
    after.pages.map((p) => p.text).join("\n\n"),
  ).map((s) => ({
    ...s,
    old_pages: locate(s.old_value, before),
    new_pages: locate(s.new_value, after),
    old_url: before.source_url,
    new_url: after.source_url,
  }));
}
