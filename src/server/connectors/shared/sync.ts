import { rotateCandidates } from "./rotation";
import { retainCatalog } from "./catalog";
import type { Db } from "../../db";
import type { Adapter, Candidate } from "./types";
import type { HtmlClient, PdfClient } from "./client";
import { writeRecord } from "./writer";
import { acquireLock } from "../../scheduler/lock";
import { healthFor, classifyFailure, safeError } from "../../scheduler/health";
import { captureRecord, createPdfCaptureSession } from "./document-capture";
import { storedDocument } from "./stored-document";
import { archiveEmaHistory } from "../../changes/archive";
import { parsePublishedHistory } from "../ema/parser";
import {
  isFocusDocument,
  focusDue,
  monitorState,
  nextMonitor,
} from "../../monitoring/policy";
import type { Prisma } from "../../../generated/prisma/client";
export interface SyncOptions {
  mode: "initial" | "incremental";
  limit: number;
  dryRun?: boolean;
  startDate?: Date;
  maxPages?: number;
  jobId?: string;
  focusOnly?: boolean;
  captureDocuments?: boolean;
  forceFocus?: boolean;
}
async function runSource(
  db: Db,
  adapter: Adapter,
  options: SyncOptions,
  client: HtmlClient,
  assertOwned: () => Promise<void>,
) {
  if (
    options.maxPages !== undefined &&
    (!Number.isInteger(options.maxPages) ||
      options.maxPages < 1 ||
      options.maxPages > 4)
  )
    throw new Error("maxPages must be 1..4");
  if (
    !Number.isInteger(options.limit) ||
    options.limit < 1 ||
    options.limit > 100
  )
    throw new Error("limit must be 1..100");
  const source = await db.source.findUnique({ where: { code: adapter.code } });
  if (!source || !source.enabled)
    throw new Error(
      "Official source Source missing or disabled; initialize sources first",
    );
  const started = new Date();
  const captureDocument = createPdfCaptureSession(
    "getPdf" in client ? (client as HtmlClient & PdfClient) : undefined,
  );
  const result = {
    mode: options.mode,
    dry_run: !!options.dryRun,
    records_found: 0,
    records_relevant: 0,
    records_new: 0,
    records_existing: 0,
    records_updated: 0,
    records_invalid: 0,
    records_skipped: 0,
    records_failed: 0,
    focus_total: 0,
    focus_selected: 0,
    focus_checked: 0,
    focus_incomplete: 0,
    status: "SUCCESS" as "SUCCESS" | "PARTIAL_SUCCESS" | "FAILED",
    warnings: [] as string[],
    errors: [] as string[],
  };
  if (!options.dryRun) {
    await db.syncLog.updateMany({
      where: { source_id: source.id, is_mock: false, finished_at: null },
      data: {
        finished_at: started,
        status: "FAILED",
        error_kind: "RUNTIME_SOURCE_LIMITATION",
        error_message: "Previous process interrupted; lock released; retrying",
      },
    });
    await db.source.update({
      where: { id: source.id },
      data: options.focusOnly ? {} : { last_sync_at: started },
    });
  }
  const log = options.dryRun
    ? null
    : await db.syncLog.create({
        data: {
          source_id: source.id,
          job_id: options.jobId,
          started_at: started,
          status: "FAILED",
          is_mock: false,
        },
      });
  let completed = 0;
  let nextCursor = source.sync_cursor;
  const storedFocus = (
    options.captureDocuments
      ? await db.regulation.findMany({
          where: { source_id: source.id, is_mock: false },
          select: {
            id: true,
            canonical_url: true,
            title_original: true,
            source_metadata: true,
            updated_at: true,
          },
        })
      : []
  ).filter((r) => isFocusDocument(adapter.code, r.title_original));
  const focusByUrl = new Map(storedFocus.map((r) => [r.canonical_url, r]));
  const failedFocus = async (candidate: Candidate, reason: string) => {
    const row = focusByUrl.get(candidate.url);
    if (!row || options.dryRun) return;
    await db.regulation.update({
      where: { id: row.id },
      data: {
        updated_at: row.updated_at,
        source_metadata: {
          ...(row.source_metadata as Prisma.InputJsonObject),
          bioreg_monitor: JSON.parse(
            JSON.stringify(
              nextMonitor(monitorState(row.source_metadata), false, reason),
            ),
          ),
        },
      },
    });
  };
  try {
    const batches: Candidate[][] = [];
    const queue = adapter.pages.map((url) => ({ url, depth: 0 }));
    const visited = new Set<string>();
    // A reviewed list of direct official chapter pages may exceed 32 entries.
    // Keep dynamic discovery bounded while visiting all configured seed pages.
    const pageLimit =
      options.maxPages || Math.max(32, adapter.pages.length + 4);
    for (
      let index = 0;
      index < queue.length && visited.size < pageLimit;
      index++
    ) {
      const { url: pageUrl, depth } = queue[index];
      if (visited.has(pageUrl)) continue;
      visited.add(pageUrl);
      try {
        const page = await client.get(pageUrl);
        const children =
          depth === 0
            ? adapter.directoryLinks?.(page.html, page.url) || []
            : [];
        for (const url of children) {
          if (!queue.some((entry) => entry.url === url))
            queue.push({ url, depth: depth + 1 });
        }
        const parsed = adapter.parseList(page.html, page.url);
        if (
          !parsed.length &&
          !children.length &&
          !adapter.recognizedEmptyDirectory?.(page.html, page.url)
        )
          throw new Error(
            "Official source list returned no recognized guidance links",
          );
        if (parsed.length)
          batches.push(parsed.map((c) => ({ ...c, sourcePage: page.url })));
      } catch (error) {
        result.records_failed++;
        result.errors.push(`${pageUrl}: ${safeError(error)}`);
      }
    }
    if (queue.some((entry) => !visited.has(entry.url)))
      result.warnings.push(
        `Directory traversal limited to ${pageLimit} pages; remaining directory pages were not checked.`,
      );
    // Round-robin prevents the first ICH category consuming every record slot.
    let listed: Candidate[] = [];
    for (let i = 0; i < Math.max(0, ...batches.map((b) => b.length)); i++)
      for (const batch of batches) if (batch[i]) listed.push(batch[i]);
    if (!listed.length) {
      result.status = "FAILED";
    }
    // The same document may appear in both recent and historical directories.
    // Deduplicate before fetching so a failed document is not retried per directory.
    const unique = new Map<string, Candidate>();
    for (const c of listed) {
      const previous = unique.get(c.url);
      unique.set(c.url, {
        ...c,
        fallbackDocument: c.fallbackDocument || previous?.fallbackDocument,
      });
    }
    listed = [...unique.values()];
    if (!options.dryRun) listed = await retainCatalog(db, source.id, listed);
    let candidates = listed.slice(0, options.limit);
    if (options.mode === "incremental" && options.limit > 1) {
      const recheckCount = Math.max(1, Math.floor(options.limit / 3));
      const stored = await db.regulation.findMany({
        where: {
          source_id: source.id,
          is_mock: false,
          canonical_url: { not: null },
        },
        orderBy: [
          { last_checked_at: { sort: "asc", nulls: "first" } },
          { id: "asc" },
        ],
        take: recheckCount,
      });
      const rechecks: Candidate[] = stored
        .filter(
          (r) =>
            !adapter.embeddedDocuments ||
            listed.some((c) => c.url === r.canonical_url),
        )
        .map(
          (r) =>
            listed.find((c) => c.url === r.canonical_url) || {
              url: r.canonical_url!,
              title: r.title_original,
              context: r.issuing_offices.join(" "),
            },
        );
      // Reserve a bounded portion for old records; recent-list reads stay bounded too.
      const selected = rotateCandidates(
        listed,
        rechecks,
        options.limit,
        source.sync_cursor,
      );
      candidates = selected.candidates;
      nextCursor = selected.nextCursor;
    }
    if (options.captureDocuments && ["EMA", "FDA"].includes(adapter.code)) {
      const focus = new Map(
        listed
          .filter((c) => isFocusDocument(adapter.code, c.title))
          .map((c) => [c.url, c]),
      );
      for (const r of storedFocus)
        if (r.canonical_url && !focus.has(r.canonical_url))
          focus.set(r.canonical_url, {
            url: r.canonical_url,
            title: r.title_original,
            context: "CMC focus recheck",
          });
      result.focus_total = focus.size;
      const due = [...focus.values()]
        .filter(
          (c) =>
            options.forceFocus ||
            focusDue(focusByUrl.get(c.url)?.source_metadata),
        )
        .sort((a, b) => {
          const left =
            monitorState(focusByUrl.get(a.url)?.source_metadata)
              ?.last_success || "";
          const right =
            monitorState(focusByUrl.get(b.url)?.source_metadata)
              ?.last_success || "";
          return left.localeCompare(right) || a.url.localeCompare(b.url);
        });
      const priority = due.slice(
        0,
        options.focusOnly
          ? options.limit
          : Math.max(1, Math.floor((options.limit * 2) / 3)),
      );
      result.focus_selected = priority.length;
      candidates = options.focusOnly
        ? priority
        : [
            ...priority,
            ...candidates.filter((c) => !priority.some((p) => p.url === c.url)),
          ].slice(0, options.limit);
      result.warnings.push(
        `Focus: ${focus.size} indexed/discovered CMC documents; ${due.length} due; ${priority.length} selected; successful PDF rechecks every 24h, failed attempts eligible after 6h. Scheduler delays are not a freshness guarantee.`,
      );
    }
    result.warnings.push(
      `Coverage: ${listed.length} discovered links on ${batches.length} configured pages; ${candidates.length} selected; next rotation ${nextCursor}. Not a complete agency archive.`,
    );
    result.records_found = candidates.length;
    const seen = new Set<string>();
    for (const candidate of candidates) {
      try {
        let detail;
        let selected = candidate;
        let normalized: ReturnType<Adapter["read"]> | undefined;
        let pageFailure: string | null = null;
        try {
          detail = candidate.document
            ? { html: "", url: candidate.url }
            : await client.get(candidate.url);
        } catch (error) {
          if (!candidate.fallbackDocument) {
            const stored =
              options.captureDocuments && focusByUrl.has(candidate.url)
                ? await db.regulation.findFirst({
                    where: {
                      source_id: source.id,
                      canonical_url: candidate.url,
                      is_mock: false,
                    },
                  })
                : null;
            if (!stored?.pdf_url) throw error;
            pageFailure = safeError(error);
            normalized = {
              data: storedDocument(stored, pageFailure),
              relevant: true,
              warnings: [],
            };
            result.records_failed++;
            result.errors.push(
              `${candidate.url}: ${pageFailure}; known official PDF recheck only; page metadata not reverified`,
            );
            detail = { html: "", url: candidate.url };
          } else {
            result.records_failed++;
            result.errors.push(
              `${candidate.url}: ${safeError(error)}; indexing verified catalog metadata only`,
            );
            selected = { ...candidate, document: candidate.fallbackDocument };
            detail = { html: "", url: candidate.url };
          }
        }
        normalized ||= adapter.read(
          detail.html,
          detail.url,
          selected,
          candidate.sourcePage || adapter.pages[0],
        );
        if (!pageFailure && detail.html)
          normalized.data.source_metadata = {
            ...normalized.data.source_metadata,
            bioreg_page_check: {
              status: "CHECKED",
              checked_at: new Date().toISOString(),
              url: detail.url,
              reason: null,
              scope: "official_page",
            },
          };
        result.warnings.push(
          ...normalized.warnings.map((w) => `${candidate.url}: ${w}`),
        );
        if (!normalized.relevant) {
          result.records_skipped++;
          completed++;
          continue;
        }
        if (
          options.captureDocuments &&
          isFocusDocument(adapter.code, normalized.data.title_original)
        ) {
          const previous = monitorState(
            focusByUrl.get(candidate.url)?.source_metadata,
          );
          try {
            normalized.data = await captureRecord(
              normalized.data,
              focusByUrl.get(candidate.url)?.source_metadata,
              captureDocument,
            );
            normalized.data.source_metadata = {
              ...normalized.data.source_metadata,
              bioreg_monitor: JSON.parse(
                JSON.stringify(
                  nextMonitor(
                    previous,
                    true,
                    pageFailure
                      ? `Official PDF checked; landing page metadata not reverified: ${pageFailure}`
                      : null,
                  ),
                ),
              ),
            };
            result.focus_checked++;
          } catch (error) {
            const reason = safeError(error);
            normalized.data.source_metadata = {
              ...normalized.data.source_metadata,
              bioreg_monitor: JSON.parse(
                JSON.stringify(nextMonitor(previous, false, reason)),
              ),
            };
            result.focus_incomplete++;
            result.records_failed++;
            result.errors.push(
              `${candidate.url}: ${reason}; page metadata retained, full-text recheck incomplete`,
            );
          }
        }
        result.records_relevant++;
        const keys = [
          normalized.data.canonical_url,
          ...(normalized.data.document_number
            ? [`number:${normalized.data.document_number}`]
            : []),
        ];
        if (keys.some((k) => seen.has(k))) {
          result.records_skipped++;
          completed++;
          continue;
        }
        keys.forEach((k) => seen.add(k));
        if (
          options.startDate &&
          normalized.data.publication_date &&
          normalized.data.publication_date < options.startDate
        ) {
          result.records_skipped++;
          completed++;
          continue;
        }
        await assertOwned();
        const outcome = await writeRecord(
          db,
          source.id,
          normalized.data,
          options.dryRun,
        );
        if (outcome === "new") result.records_new++;
        else {
          result.records_existing++;
          if (outcome === "updated") result.records_updated++;
          else result.records_skipped++;
        }
        if (
          !options.dryRun &&
          options.captureDocuments &&
          adapter.code === "EMA" &&
          isFocusDocument("EMA", normalized.data.title_original) &&
          parsePublishedHistory(detail.html, detail.url).length >= 2
        ) {
          try {
            const row = await db.regulation.findFirst({
              where: {
                source_id: source.id,
                canonical_url: normalized.data.canonical_url,
              },
              select: { id: true },
            });
            if (row) {
              const archive = await archiveEmaHistory(
                db,
                row.id,
                normalized.data.canonical_url,
                detail.html,
                captureDocument,
              );
              result.warnings.push(
                `${candidate.url}: official archive editions=${archive.editions}, appended=${archive.added}, verified pairs=${archive.verified_pairs}; historical upload, not a new regulatory event.`,
              );
            }
          } catch (error) {
            result.records_failed++;
            result.errors.push(
              `${candidate.url}: historical editions incomplete: ${safeError(error)}`,
            );
          }
        }
        completed++;
      } catch (error) {
        result.records_failed++;
        result.records_invalid++;
        result.errors.push(`${candidate.url}: ${safeError(error)}`);
        if (
          options.captureDocuments &&
          isFocusDocument(adapter.code, candidate.title)
        ) {
          result.focus_incomplete++;
          await failedFocus(candidate, safeError(error));
        }
      }
    }
    result.status = result.records_failed
      ? completed
        ? "PARTIAL_SUCCESS"
        : "FAILED"
      : "SUCCESS";
  } catch (error) {
    result.status = "FAILED";
    result.records_failed++;
    result.errors.push(safeError(error));
  }
  if (log) {
    await db.$transaction(async (tx) => {
      await tx.syncLog.update({
        where: { id: log.id },
        data: {
          finished_at: new Date(),
          status: result.status,
          records_found: result.records_found,
          records_new: result.records_new,
          records_updated: result.records_updated,
          records_failed: result.records_failed,
          error_kind: classifyFailure(result.errors),
          error_message: result.errors.length
            ? result.errors.join("\n").slice(0, 8000)
            : null,
        },
      });
      await tx.source.update({
        where: { id: source.id },
        data: {
          sync_cursor: options.focusOnly ? source.sync_cursor : nextCursor,
          last_status:
            options.focusOnly &&
            result.status === "SUCCESS" &&
            source.last_status === "DEGRADED"
              ? source.last_status
              : healthFor(result.status, result.errors),
          ...(result.status === "SUCCESS" && !options.focusOnly
            ? { last_success_at: new Date() }
            : result.status !== "SUCCESS"
              ? { last_failure_at: new Date() }
              : {}),
        },
      });
    });
  }
  return result;
}
export async function* syncSources(
  db: Db,
  adapters: Adapter[],
  options: SyncOptions,
) {
  for (const adapter of adapters) {
    try {
      yield {
        source: adapter.code,
        ...(await syncSource(db, adapter, options)),
      };
    } catch (error) {
      yield {
        source: adapter.code,
        status: "FAILED" as const,
        errors: [safeError(error)],
      };
    }
  }
}
export async function syncSource(
  db: Db,
  adapter: Adapter,
  options: SyncOptions,
  client: HtmlClient = adapter.client,
) {
  if (options.dryRun)
    return runSource(db, adapter, options, client, async () => {});
  const lock = await acquireLock(db, "source:" + adapter.code);
  try {
    const guarded: HtmlClient = {
      get: async (url) => {
        await lock.assertOwned();
        const response = await client.get(url);
        await lock.assertOwned();
        return response;
      },
    };
    return await runSource(db, adapter, options, guarded, lock.assertOwned);
  } finally {
    await lock.release();
  }
}
