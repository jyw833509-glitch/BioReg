import { measure } from "./performance";
import { syncLogDisplayStatus } from "../lib/sync-status";
import { publicRead } from "./public-read";
import { changeRepository } from "./repositories/change-repository";
import { sequential } from "./sequential";
import { db } from "./db";
import { officialComparisons } from "./changes/archive";
import { regulationRepository } from "./repositories/regulation-repository";
import {
  getDashboard,
  getTopicCounts,
} from "./repositories/dashboard-repository";
import { sourceRepository } from "./repositories/source-repository";
import { syncLogRepository } from "./repositories/sync-log-repository";
import { watchlistRepository } from "./repositories/watchlist-repository";
import type { Query } from "./validation";
import type { LogView, SourceView, WatchlistView } from "../lib/view-types";
async function buildPageData(page: string, query: Query, id?: string) {
  const client = db();
  const repo = regulationRepository(client);
  const [dashboard, sources, logs, watchlists, record, result] =
    await sequential([
      () =>
        page === "dashboard" ? getDashboard(client) : Promise.resolve(null),
      () =>
        page === "agencies"
          ? sourceRepository(client).list()
          : Promise.resolve([]),
      () =>
        ["settings", "agencies"].includes(page)
          ? syncLogRepository(client).list()
          : Promise.resolve([]),
      () =>
        ["watchlist", "settings"].includes(page)
          ? watchlistRepository(client).list()
          : Promise.resolve([]),
      () => (id ? repo.getById(id) : Promise.resolve(null)),
      () =>
        id ||
        !["regulations", "today", "updates", "reports", "ai-tools"].includes(
          page,
        )
          ? Promise.resolve({
              data: [],
              pagination: { page: 1, pageSize: 20, total: 0, totalPages: 1 },
            })
          : page === "today"
            ? repo.getToday(query, true)
            : page === "updates"
              ? repo.getUpdated(query, true)
              : repo.list(query, true),
    ]);
  return {
    searchCoverage:
      page === "regulations" && !id
        ? (
            await client.source.findMany({
              select: {
                code: true,
                enabled: true,
                last_status: true,
                last_sync_at: true,
                last_success_at: true,
                _count: {
                  select: {
                    regulations: { where: { is_mock: false } },
                    catalog_entries: true,
                  },
                },
              },
            })
          ).map((s) => ({
            code: s.code,
            status: s.enabled ? s.last_status : "DISABLED",
            lastSync: s.last_sync_at?.toISOString() || null,
            lastSuccess: s.last_success_at?.toISOString() || null,
            documents: s._count.regulations,
            discovered: s._count.catalog_entries,
          }))
        : [],
    dashboard,
    officialComparisons: record ? officialComparisons(record.versions) : [],
    topicCounts: page === "topics" ? await getTopicCounts(client) : {},
    changeEvents:
      page === "updates" || id ? await changeRepository(client).list(id) : [],
    sources: sources.map((s) => ({
      ...s,
      last_sync_at: s.last_sync_at?.toISOString() || null,
      last_success_at: s.last_success_at?.toISOString() || null,
      last_failure_at: s.last_failure_at?.toISOString() || null,
      health: s.enabled ? s.last_status : "DISABLED",
      official_count: s._count.regulations,
      latest_regulation: s.regulations[0] || null,
      sync_status: s.sync_logs[0]
        ? syncLogDisplayStatus(s.sync_logs[0])
        : "NOT_CONNECTED",
      sync_error: s.sync_logs[0]?.error_message || null,
      sync_error_kind: s.sync_logs[0]?.error_kind || null,
      sync_records_found: s.sync_logs[0]?.records_found || 0,
      sync_records_failed: s.sync_logs[0]?.records_failed || 0,
    })) as SourceView[],
    logs: logs.map((l) => ({
      ...l,
      status: syncLogDisplayStatus(l),
      source: l.source.code,
      started_at: l.started_at.toISOString(),
      finished_at: l.finished_at?.toISOString() || null,
    })) as LogView[],
    watchlists: watchlists.map((w) => ({ ...w })) as WatchlistView[],
    record: record
      ? {
          ...record,
          versions: record.versions.filter(
            (v) => !v.version_name.startsWith("archive:"),
          ),
        }
      : null,
    regulations: result.data,
    pagination: result.pagination,
  };
}

export async function getPageData(page: string, query: Query, id?: string) {
  const cacheable =
    !id &&
    [
      "regulations",
      "today",
      "updates",
      "topics",
      "agencies",
      "reports",
      "ai-tools",
    ].includes(page);
  const { value, metrics } = await measure("page." + page, () =>
    cacheable
      ? publicRead("page:" + page + ":" + JSON.stringify(query), () =>
          buildPageData(page, query, id),
        )
      : buildPageData(page, query, id),
  );
  console.info("BioReg performance", metrics);
  return { ...value, performance: metrics };
}
