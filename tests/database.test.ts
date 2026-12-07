import { buildContext } from "../src/server/ai/context";
import { generate, promptRequest } from "../src/server/ai/generator";
import { getDashboard as getDashboardV100 } from "./dashboard-v100";
import { measure } from "../src/server/performance";
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { loadEnvConfig } from "@next/env";
import { createClient, type Db } from "../src/server/db";
import { seedDatabase } from "../prisma/seed-data";
import { regulationRepository } from "../src/server/repositories/regulation-repository";
import { regulationVersionRepository } from "../src/server/repositories/regulation-version-repository";
import { sourceRepository } from "../src/server/repositories/source-repository";
import { syncLogRepository } from "../src/server/repositories/sync-log-repository";
import { watchlistRepository } from "../src/server/repositories/watchlist-repository";
import { getDashboard } from "../src/server/repositories/dashboard-repository";
import {
  querySchema,
  parseQuery,
  watchlistSchema,
} from "../src/server/validation";
import { sameOrigin } from "../src/server/http";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  parseList,
  parseDetail,
  RECENT_URL,
} from "../src/server/connectors/fda/parser";
import { normalize } from "../src/server/connectors/fda/normalizer";
import { writeRecord } from "../src/server/connectors/fda/writer";
import { syncFda } from "../src/server/connectors/fda/sync";
import { adapters } from "../src/server/connectors/registry";
import { syncSource, syncSources } from "../src/server/connectors/shared/sync";
import { sourcePreflight } from "../src/server/connectors/preflight";
import { runScheduler } from "../src/server/scheduler/run";
import { acquireLock, SyncBusyError } from "../src/server/scheduler/lock";
import { normalizeDocument } from "../src/server/connectors/shared/normalizer";
import type { Adapter } from "../src/server/connectors/shared/types";
import type { Prisma } from "../src/generated/prisma/client";
loadEnvConfig(process.cwd());
const schema = "bioreg_test_" + randomUUID().replaceAll("-", "");
let client: Db;
let admin: Db;
let testUrl: string;
function migration() {
  const result = spawnSync(
    process.execPath,
    ["node_modules/prisma/build/index.js", "migrate", "deploy"],
    {
      cwd: process.cwd(),
      env: { ...process.env, DIRECT_URL: testUrl },
      encoding: "utf8",
      windowsHide: true,
    },
  );
  assert.equal(
    result.status,
    0,
    "Prisma migration failed in isolated test schema",
  );
}
before(async () => {
  const original = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
  assert.ok(
    original,
    "A PostgreSQL DATABASE_URL is required; database tests are never silently skipped.",
  );
  admin = createClient(original);
  await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
  const url = new URL(original);
  url.searchParams.set("schema", schema);
  testUrl = url.toString();
  migration();
  client = createClient(testUrl);
});
after(async () => {
  await client?.$disconnect();
  if (admin) {
    assert.match(schema, /^bioreg_test_[a-f0-9]{32}$/);
    await admin.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.$disconnect();
  }
});
function data(id: string): Prisma.RegulationUncheckedCreateInput {
  return {
    id,
    source_id: "source-fda",
    regulator: "FDA",
    country_or_region: "United States",
    title_original: `Development / Mock Data ${id}`,
    title_zh: `开发示例 ${id}`,
    document_number: `TEST-${id}`,
    document_type: "DRAFT_GUIDANCE",
    status: "DRAFT",
    publication_date: new Date("2000-01-01"),
    importance_level: "LOW",
    keywords: ["UniqueKeyword"],
    categories: ["Test Category"],
    product_types: ["Vaccine"],
    development_stages: ["Phase I"],
    affected_departments: ["QA"],
    official_summary: null,
    official_url: null,
    is_mock: true,
  };
}
test("PostgreSQL connection and repeatable migration", async () => {
  const rows = await client.$queryRaw<{ version: string }[]>`SELECT version()`;
  assert.match(rows[0].version, /PostgreSQL/);
  migration();
  assert.equal(await client.source.count(), 0);
});
test("empty database returns zero aggregates and empty paginated results", async () => {
  const dashboard = await getDashboard(client);
  assert.equal(dashboard.total, 0);
  assert.equal(dashboard.todayNew, 0);
  assert.equal(dashboard.monitoredAgencies, 0);
  for (const result of [
    await regulationRepository(client).list(),
    await regulationRepository(client).getToday(),
    await regulationRepository(client).getUpdated(),
  ]) {
    assert.equal(result.data.length, 0);
    assert.equal(result.pagination.total, 0);
    assert.equal(result.pagination.totalPages, 1);
  }
});
test("idempotent seed preserves records and keeps every fixture explicitly mock", async () => {
  await seedDatabase(client);
  const before = await client.regulation.count();
  const versions = await client.regulationVersion.count();
  await seedDatabase(client);
  assert.equal(before, 15);
  assert.equal(await client.regulation.count(), before);
  assert.equal(await client.regulationVersion.count(), versions);
  assert.equal(await client.source.count(), 8);
  assert.equal(await client.syncLog.count(), 5);
  assert.equal(await client.watchlist.count(), 1);
  assert.equal(await client.regulation.count({ where: { is_mock: false } }), 0);
  assert.equal(
    await client.regulation.count({ where: { official_url: { not: null } } }),
    0,
  );
});
test("source codes and Source → Regulation / SyncLog relations", async () => {
  const repo = sourceRepository(client);
  assert.equal((await repo.list()).length, 8);
  assert.notEqual(
    (await repo.getByCode("NMPA"))?.id,
    (await repo.getByCode("CDE"))?.id,
  );
  const source = await client.source.findUniqueOrThrow({
    where: { code: "FDA" },
    include: { regulations: true, sync_logs: true },
  });
  assert.equal(source.regulations.length, 3);
  assert.equal(source.sync_logs.length, 1);
  await assert.rejects(
    regulationRepository(client).create({
      ...data("wrong-source"),
      source_id: "source-ema",
    }),
  );
});
test("Regulation create, read, update and explicit upsert use the unified repository", async () => {
  const repo = regulationRepository(client);
  await repo.create(data("crud"));
  assert.equal((await repo.getById("crud"))?.title_zh, "开发示例 crud");
  await repo.update("crud", { title_zh: "更新的系统译文" });
  assert.equal((await repo.getById("crud"))?.title_zh, "更新的系统译文");
  await repo.upsert("crud", data("crud"), { summary_zh: "System summary" });
  assert.equal((await repo.getById("crud"))?.summary_zh, "System summary");
  assert.equal(await repo.getById("missing"), null);
});
test("database-level search includes Chinese, original title, document number and keywords", async () => {
  const repo = regulationRepository(client);
  for (const q of [
    "治疗性蛋白",
    "Manufacturing changes",
    "DEMO-FDA-001",
    "UniqueKeyword",
  ])
    assert.ok((await repo.search(q)).pagination.total > 0, q);
  assert.equal((await repo.search("' OR 1=1 --")).pagination.total, 0);
  await repo.create({
    ...data("official-summary"),
    is_mock: false,
    official_url: "https://www.fda.gov/example",
    canonical_url: "https://www.fda.gov/example",
    official_summary: "OfficialSummarySearchFixture",
    docket_number: "FDA-2026-D-987654",
  });
  assert.equal(
    (await repo.search("OfficialSummarySearchFixture")).data[0].id,
    "official-summary",
  );
});
test("FDA docket search works in full and compact lists without a document number", async () => {
  const repo = regulationRepository(client);
  for (const lightweight of [false, true]) {
    const result = await repo.list({ q: "FDA-2026-D-987654" }, lightweight);
    assert.equal(result.pagination.total, 1);
    assert.equal(result.data[0].id, "official-summary");
  }
  const ranked = await repo.list({ q: "FDA-2026-D-987654", sort: "Relevance" });
  assert.equal(ranked.data[0].id, "official-summary");
});
test("database filters for regulator, status, importance, date and multi-value fields", async () => {
  const repo = regulationRepository(client);
  assert.ok(
    (await repo.filter({ regulator: "EMA" })).data.every(
      (r) => r.regulator === "EMA",
    ),
  );
  assert.ok(
    (await repo.filter({ status: "DRAFT" })).data.every(
      (r) => r.status === "Draft",
    ),
  );
  assert.ok(
    (await repo.filter({ importance_level: "CRITICAL" })).data.every(
      (r) => r.importance_level === "Critical",
    ),
  );
  const rows = (
    await repo.filter({
      date: "2000-01-01",
      dateTo: "2000-01-01",
      categories: "Test Category",
      product_types: "Vaccine",
      development_stages: "Phase I",
      affected_departments: "QA",
      document_type: "DRAFT_GUIDANCE",
    })
  ).data;
  assert.ok(rows.length > 0);
  assert.ok(rows.every((r) => r.publication_date === "2000-01-01"));
  assert.equal(
    (await repo.filter({ regulator: "EMA", categories: "Test Category" }))
      .pagination.total,
    0,
  );
});
test("database pagination never returns the full dataset and sorting is deterministic", async () => {
  const repo = regulationRepository(client);
  for (let i = 0; i < 25; i++)
    await repo.create({
      ...data(`page-${i}`),
      keywords: ["PaginationFixture"],
    });
  const first = await repo.search("PaginationFixture", {
    page: 1,
    pageSize: 20,
  });
  const second = await repo.search("PaginationFixture", {
    page: 2,
    pageSize: 20,
  });
  assert.equal(first.pagination.total, 25);
  assert.equal(first.pagination.totalPages, 2);
  assert.equal(first.data.length, 20);
  assert.equal(second.data.length, 5);
  assert.equal(
    new Set([...first.data, ...second.data].map((r) => r.id)).size,
    25,
  );
  for (const sort of [
    "Newest",
    "Recently Updated",
    "Importance",
    "Regulator",
  ] as const) {
    const a = await repo.list({ sort, pageSize: 2 });
    const b = await repo.list({ sort, pageSize: 2 });
    assert.deepEqual(
      a.data.map((r) => r.id),
      b.data.map((r) => r.id),
    );
  }
  assert.equal(
    (await repo.list({ sort: "Importance", pageSize: 1 })).data[0]
      .importance_level,
    "Critical",
  );
});
test("Today, Updates, recent and high-priority queries read PostgreSQL", async () => {
  const repo = regulationRepository(client);
  assert.ok((await repo.getToday()).pagination.total >= 15);
  assert.ok((await repo.getUpdated()).pagination.total >= 15);
  assert.equal((await repo.getRecent(3)).data.length, 3);
  assert.ok(
    (await repo.getHighPriority()).every((r) =>
      ["Critical", "High"].includes(r.importance_level),
    ),
  );
});
test("version relation, explicit append, immutable history and parent consistency", async () => {
  const repo = regulationVersionRepository(client);
  const before = await repo.list("mock-1");
  assert.equal(before.length, 2);
  const latest = before[0];
  await repo.create({
    id: "explicit-v3",
    regulation_id: "mock-1",
    version_name: "3.0",
    publication_date: new Date("2026-09-09"),
    status: "FINAL",
    content_snapshot: "Development / Mock Data — explicitly supplied snapshot",
    previous_version_id: latest.id,
    change_detected: "Supplied fixture version",
  });
  assert.equal((await repo.list("mock-1")).length, 3);
  assert.equal(
    (await repo.list("mock-1")).find((v) => v.id === latest.id)
      ?.content_snapshot,
    latest.content_snapshot,
  );
  await assert.rejects(
    client.regulationVersion.update({
      where: { id: latest.id },
      data: { content_snapshot: "overwrite" },
    }),
  );
  await assert.rejects(
    repo.create({
      regulation_id: "mock-2",
      version_name: "bad",
      status: "DRAFT",
      publication_date: new Date(),
      content_snapshot: "Invalid parent",
      previous_version_id: latest.id,
    }),
  );
});
test("deduplication indexes allow null identities but reject same-source duplicates", async () => {
  const repo = regulationRepository(client);
  await assert.rejects(
    repo.create({ ...data("duplicate"), document_number: "DEMO-FDA-001" }),
  );
  await repo.create({
    ...data("nullable-a"),
    document_number: null,
    title_original: "Generic title",
    publication_date: new Date("2000-01-01"),
  });
  await repo.create({
    ...data("nullable-b"),
    document_number: null,
    title_original: "Generic title",
    publication_date: new Date("2000-01-02"),
  });
  await assert.rejects(
    repo.create({
      ...data("nullable-duplicate"),
      document_number: null,
      title_original: "Generic title",
      publication_date: new Date("2000-01-01"),
    }),
  );
  await assert.rejects(
    repo.create({ ...data("empty-number"), document_number: "" }),
  );
});
test("SyncLog accepts writes, enforces source foreign key and nonnegative counts", async () => {
  const repo = syncLogRepository(client);
  await repo.create({
    source_id: "source-fda",
    started_at: new Date(),
    status: "PARTIAL_SUCCESS",
    records_found: 2,
    records_new: 1,
    records_failed: 1,
    is_mock: true,
  });
  assert.ok((await repo.list()).some((l) => l.status === "PARTIAL_SUCCESS"));
  await assert.rejects(
    repo.create({
      source_id: "missing",
      started_at: new Date(),
      status: "FAILED",
    }),
  );
  await assert.rejects(
    repo.create({
      source_id: "source-fda",
      started_at: new Date(),
      status: "FAILED",
      records_failed: -1,
    }),
  );
});
test("Watchlist saves, updates and survives a separate client connection", async () => {
  const repo = watchlistRepository(client);
  const input = watchlistSchema.parse({
    name: "Persistent watch",
    regulators: ["FDA", "CDE"],
    keywords: ["CMC"],
  });
  const row = await repo.create(input);
  await repo.update(row.id, { ...input, enabled: false });
  const other = createClient(testUrl);
  try {
    assert.equal(
      (await watchlistRepository(other).getById(row.id))?.enabled,
      false,
    );
  } finally {
    await other.$disconnect();
  }
  await repo.remove(row.id);
  assert.equal(await repo.getById(row.id), null);
});
test("API inputs and same-origin write boundary are validated", () => {
  assert.equal(
    parseQuery({ status: "Draft", document_type: "Final Guidance" })
      .document_type,
    "FINAL_GUIDANCE",
  );
  assert.throws(() => querySchema.parse({ page: 0 }));
  assert.throws(() => querySchema.parse({ pageSize: 101 }));
  assert.throws(() => parseQuery({ date: "2026-02-30" }));
  assert.throws(() =>
    watchlistSchema.parse({ name: "x", regulators: ["BAD"] }),
  );
  assert.equal(
    sameOrigin(
      new Request("http://localhost:3000/api/watchlists", {
        headers: { origin: "https://evil.example" },
      }),
    ),
    false,
  );
  assert.equal(
    sameOrigin(
      new Request("http://localhost:3000/api/watchlists", {
        headers: { origin: "http://localhost:3000" },
      }),
    ),
    true,
  );
});

test("FDA transactional upsert, immutable history, concurrent dedup and read-only dry run", async () => {
  const html = readFileSync("tests/fixtures/fda/detail.html", "utf8");
  const candidate = parseList(
    readFileSync("tests/fixtures/fda/list.html", "utf8"),
    RECENT_URL,
  )[0];
  const raw = parseDetail(html, candidate.url, candidate, RECENT_URL);
  const data = normalize(raw).data;
  const before = await client.regulation.count();
  assert.equal(await writeRecord(client, "source-fda", data, true), "new");
  assert.equal(await client.regulation.count(), before);
  const outcomes = await Promise.all([
    writeRecord(client, "source-fda", data),
    writeRecord(client, "source-fda", data),
  ]);
  assert.deepEqual(outcomes.sort(), ["existing", "new"]);
  const original = await client.regulation.findFirstOrThrow({
    where: { canonical_url: data.canonical_url, is_mock: false },
  });
  assert.equal(original.is_new, true);
  assert.equal(await writeRecord(client, "source-fda", data), "existing");
  const unchanged = await client.regulation.findUniqueOrThrow({
    where: { id: original.id },
  });
  assert.equal(unchanged.updated_at.getTime(), original.updated_at.getTime());
  const changed = normalize({ ...raw, status: "Draft" }).data;
  assert.equal(await writeRecord(client, "source-fda", changed), "updated");
  const row = await client.regulation.findUniqueOrThrow({
    where: { id: original.id },
    include: { versions: true },
  });
  assert.equal(row.versions.length, 2);
  assert.equal(row.is_updated, true);
  assert.equal(row.is_new, false);
  assert.equal(
    row.first_detected_at.getTime(),
    original.first_detected_at.getTime(),
  );
  assert.equal(row.versions.filter((v) => v.previous_version_id).length, 1);
});

test("FDA sync logs, dry-run isolation and per-record failure isolation", async () => {
  const list = readFileSync("tests/fixtures/fda/list.html", "utf8");
  const detail = readFileSync("tests/fixtures/fda/detail.html", "utf8");
  const fake = {
    get: async (url: string) => ({
      url,
      html:
        url === RECENT_URL ||
        /\/(cellular-gene-therapy-guidances|general-biologics-guidances|industry-information-and-guidance)$/.test(
          url,
        )
          ? list
          : detail,
    }),
  };
  const before = await client.syncLog.count();
  const sources = await client.source.findUniqueOrThrow({
    where: { code: "FDA" },
  });
  const dry = await syncFda(
    client,
    { mode: "initial", limit: 5, dryRun: true },
    fake,
  );
  assert.equal(dry.status, "SUCCESS");
  assert.equal(await client.syncLog.count(), before);
  assert.equal(
    (
      await client.source.findUniqueOrThrow({ where: { code: "FDA" } })
    ).last_sync_at?.getTime(),
    sources.last_sync_at?.getTime(),
  );
  const brokenList = list.replace(
    "</ul>",
    '<li><a href="/regulatory-information/search-fda-guidance-documents/broken">Broken</a></li></ul>',
  );
  const partial = await syncFda(
    client,
    { mode: "initial", limit: 5 },
    {
      get: async (url: string) => ({
        url,
        html:
          url === RECENT_URL ||
          /\/(cellular-gene-therapy-guidances|general-biologics-guidances|industry-information-and-guidance)$/.test(
            url,
          )
            ? brokenList
            : url.endsWith("broken")
              ? "<h1>Invalid</h1>"
              : detail,
      }),
    },
  );
  assert.equal(partial.status, "PARTIAL_SUCCESS");
  assert.equal(partial.records_failed, 1);
  const log = await client.syncLog.findFirstOrThrow({
    where: { is_mock: false },
    orderBy: { started_at: "desc" },
  });
  assert.equal(log.status, "PARTIAL_SUCCESS");
  assert.ok(log.finished_at);
  assert.equal(log.records_failed, 1);
  const failed = await syncFda(
    client,
    { mode: "initial", limit: 1 },
    {
      get: async () => {
        throw new Error("FDA HTTP 503");
      },
    },
  );
  assert.equal(failed.status, "FAILED");
  const incremental = await syncFda(
    client,
    { mode: "incremental", limit: 1 },
    fake,
  );
  assert.equal(incremental.status, "SUCCESS");
  assert.ok(incremental.records_found <= 2);
  assert.equal(incremental.records_new, 0);
});

test("All five additional adapters share dry-run, upsert, source-local identity and logs", async () => {
  for (const code of ["EMA", "NMPA", "CDE", "ICH", "PMDA"]) {
    const base = { ...adapters[code], pages: adapters[code].pages.filter(p => code === "EMA" ? p.endsWith("/biologicals-finished-product") : !p.endsWith(".json") || code === "ICH") },
      name = code.toLowerCase();
    const fixture = readFileSync(
      `tests/fixtures/${name}/${code === "NMPA" ? "english-list" : "list"}.${code === "ICH" ? "json" : "html"}`,
      "utf8",
    );
    const detail =
      code === "ICH" || code === "PMDA"
        ? ""
        : readFileSync(
            `tests/fixtures/${name}/${code === "NMPA" ? "english-detail" : "detail"}.html`,
            "utf8",
          );
    const adapter = {
      ...base,
      pages: [base.pages[0]],
      client: {
        get: async (url: string) => ({
          url,
          html: url === base.pages[0] ? fixture : detail,
        }),
      },
    };
    const before = await client.regulation.count();
    const logs = await client.syncLog.count();
    const dry = await syncSource(client, adapter, {
      mode: "initial",
      limit: 1,
      dryRun: true,
    });
    assert.equal(dry.status, "SUCCESS", code);
    assert.equal(dry.records_new, 1, code);
    assert.equal(await client.regulation.count(), before);
    assert.equal(await client.syncLog.count(), logs);
    const first = await syncSource(client, adapter, {
      mode: "initial",
      limit: 1,
    });
    assert.equal(first.records_new, 1, code);
    const repeat = await syncSource(client, adapter, {
      mode: "incremental",
      limit: 1,
    });
    assert.equal(repeat.records_new, 0, code);
    assert.equal(repeat.records_existing, 1, code);
    const source = await client.source.findUniqueOrThrow({
      where: { code: code as "EMA" | "NMPA" | "CDE" | "ICH" | "PMDA" },
    });
    const log = await client.syncLog.findFirstOrThrow({
      where: { source_id: source.id, is_mock: false },
      orderBy: { started_at: "desc" },
    });
    assert.equal(log.status, "SUCCESS");
  }
});

test("Directory traversal keeps a failed child visible while indexing a verified sibling", async () => {
  const visited: string[] = [];
  const candidate = {
    url: "https://www.ema.europa.eu/en/scientific-guidelines/test-directory-document",
    title: "Biological quality directory document",
    context: "Biologicals",
    document: {
      title: "Biological quality directory document",
      url: "https://www.ema.europa.eu/en/scientific-guidelines/test-directory-document",
      sourcePage: "https://www.ema.europa.eu/good",
      content:
        "Public official directory entry for this biological quality document.",
      type: "Guideline",
      status: "",
      attachments: [],
    },
  };
  const adapter: Adapter = {
    ...adapters.EMA,
    pages: ["https://www.ema.europa.eu/hub"],
    directoryLinks: () => [
      "https://www.ema.europa.eu/good",
      "https://www.ema.europa.eu/blocked",
    ],
    parseList: (_html, url) => (url.endsWith("/good") ? [candidate] : []),
    read: () =>
      normalizeDocument(
        candidate.document,
        "EMA",
        () => "GUIDELINE",
        () => "UNKNOWN",
      ),
    client: {
      get: async (url) => {
        visited.push(url);
        if (url.endsWith("/blocked"))
          throw new Error("official source HTTP 403");
        return { html: "public directory", url };
      },
    },
  };
  const result = await syncSource(client, adapter, {
    mode: "initial",
    limit: 10,
    dryRun: true,
  });
  assert.equal(result.status, "PARTIAL_SUCCESS");
  assert.equal(result.records_found, 1);
  assert.equal(result.records_new, 1);
  assert.equal(result.records_failed, 1);
  assert.match(result.errors.join(" "), /blocked.*403/);
  assert.equal(visited.length, 3);
});

test("One blocked source cannot prevent another source from persisting", async () => {
  const fixture = readFileSync("tests/fixtures/ema/list.html", "utf8"),
    detail = readFileSync("tests/fixtures/ema/detail.html", "utf8");
  const good = {
    ...adapters.EMA,
    pages: [adapters.EMA.pages.find(p => p.endsWith("/biologicals-finished-product"))!],
    client: {
      get: async (url: string) => ({
        url,
        html: url === adapters.EMA.pages.find(p => p.endsWith("/biologicals-finished-product"))! ? fixture : detail,
      }),
    },
  };
  const bad = {
    ...adapters.NMPA,
    client: {
      get: async () => {
        throw new Error("official source HTTP 412");
      },
    },
  };
  const results = [];
  for await (const result of syncSources(client, [bad, good], {
    mode: "initial",
    limit: 1,
  }))
    results.push(result);
  assert.equal(results[0].status, "FAILED");
  assert.equal(results[1].status, "SUCCESS");
  assert.ok(
    await client.regulation.count({
      where: { regulator: "EMA", is_mock: false },
    }),
  );
});

test("A blocked category retains successful categories but reports PARTIAL_SUCCESS", async () => {
  const base = adapters.PMDA;
  const body = readFileSync("tests/fixtures/pmda/list.html", "utf8");
  const adapter = {
    ...base,
    client: {
      get: async (url: string) => {
        if (url === base.pages[0]) throw new Error("official source HTTP 202");
        return { url, html: body };
      },
    },
  };
  const result = await syncSource(client, adapter, {
    mode: "initial",
    limit: 1,
  });
  assert.equal(result.status, "PARTIAL_SUCCESS");
  assert.equal(result.records_found, 1);
  assert.equal(result.records_failed, 1);
  assert.equal(result.records_existing + result.records_new, 1);
  assert.match(result.errors[0], /202/);
});

test("Source preflight cannot be cleared by mock successes, partial runs or stale history", async () => {
  await client.syncLog.create({
    data: {
      source_id: "source-pmda",
      is_mock: true,
      status: "SUCCESS",
      started_at: new Date(),
      finished_at: new Date(),
      records_found: 100,
    },
  });
  const current = await sourcePreflight(client);
  const pmda = current.sources.find((r) => r.source === "PMDA")!;
  assert.equal(pmda.result, "FAIL");
  assert.equal(pmda.latest_status, "PARTIAL_SUCCESS");
  const stale = await sourcePreflight(
    client,
    new Date(Date.now() + 2 * 86400000),
  );
  assert.ok(
    stale.sources.every((r) =>
      r.blockers.includes("NO_SUCCESS_WITHIN_24_HOURS"),
    ),
  );
});

test("Production queries and dashboard hide mock data unless explicitly opted in", async () => {
  const previous = process.env.NODE_ENV,
    flag = process.env.BIOREG_INCLUDE_MOCK_DATA;
  try {
    Object.assign(process.env, { NODE_ENV: "production" });
    delete process.env.BIOREG_INCLUDE_MOCK_DATA;
    const expected = await client.regulation.count({
      where: { is_mock: false },
    });
    const result = await regulationRepository(client).list();
    assert.equal(result.pagination.total, expected);
    assert.ok(result.data.every((r) => !r.is_mock));
    assert.equal(await regulationRepository(client).getById("mock-1"), null);
    const stats = await getDashboard(client);
    assert.equal(stats.total, expected);
    assert.equal(stats.mockTotal, 0);
    process.env.BIOREG_INCLUDE_MOCK_DATA = "true";
    assert.ok(
      (await regulationRepository(client).list()).pagination.total > expected,
    );
  } finally {
    if (previous === undefined) Reflect.deleteProperty(process.env, "NODE_ENV");
    else Object.assign(process.env, { NODE_ENV: previous });
    if (flag === undefined) delete process.env.BIOREG_INCLUDE_MOCK_DATA;
    else process.env.BIOREG_INCLUDE_MOCK_DATA = flag;
  }
});

function scheduledAdapter(
  base: Adapter,
  fail: () => boolean = () => false,
): Adapter {
  const url = new URL("/scheduler-test-guideline", base.pages[0]).toString();
  const document = {
    title: "Biological quality scheduler test",
    content: "Official fixture describing biological quality requirements.",
    url,
    sourcePage: base.pages[0],
    type: "Guideline",
    status: "",
    attachments: [],
  };
  return {
    ...base,
    pages: [base.pages[0]],
    client: {
      get: async (u) => {
        if (fail())
          throw new Error("official source HTTP 202 verification page");
        return { url: u, html: "<h1>Official fixture</h1>" };
      },
    },
    parseList: () => [{ url, title: document.title, context: "", document }],
    read: () =>
      normalizeDocument(
        document,
        base.code,
        () => "GUIDELINE",
        () => "UNKNOWN",
      ),
  };
}
test("Scheduler invokes six sources; access denial preserves records and later recovery uses same adapter", async () => {
  let blocked = true;
  const six = Object.values(adapters).map((a) =>
    scheduledAdapter(a, () => a.code === "CDE" && blocked),
  );
  const count = await client.regulation.count({ where: { regulator: "CDE" } });
  const versions = await client.regulationVersion.count({
    where: { regulation: { regulator: "CDE" } },
  });
  const first = await runScheduler(client, six, {
    mode: "incremental",
    limit: 1,
  });
  assert.equal(first.status, "PARTIAL_SUCCESS");
  assert.equal(first.sources.length, 8);
  assert.equal(
    first.sources.find((s) => s.source === "CDE")?.health,
    "DEGRADED",
  );
  assert.equal(
    await client.regulation.count({ where: { regulator: "CDE" } }),
    count,
  );
  assert.equal(
    await client.regulationVersion.count({
      where: { regulation: { regulator: "CDE" } },
    }),
    versions,
  );
  assert.equal(
    await client.syncLog.count({ where: { job_id: first.job_id } }),
    8,
  );
  const failed = await client.source.findUniqueOrThrow({
    where: { code: "CDE" },
  });
  assert.ok(failed.last_sync_at && failed.last_failure_at);
  blocked = false;
  const recovered = await runScheduler(client, six, {
    mode: "incremental",
    limit: 1,
  });
  assert.equal(recovered.status, "SUCCESS");
  const healthy = await client.source.findUniqueOrThrow({
    where: { code: "CDE" },
  });
  assert.equal(healthy.last_status, "HEALTHY");
  assert.ok(healthy.last_success_at);
  assert.equal(
    healthy.last_failure_at?.getTime(),
    failed.last_failure_at?.getTime(),
  );
});
test("Session locks prevent overlapping scheduler and direct source jobs and release cleanly", async () => {
  const lock = await acquireLock(client, "source:FDA");
  try {
    await assert.rejects(
      syncSource(client, scheduledAdapter(adapters.FDA), {
        mode: "initial",
        limit: 1,
      }),
      SyncBusyError,
    );
  } finally {
    await lock.release();
  }
  const global = await acquireLock(client, "scheduler");
  const jobs = await client.syncJob.count();
  try {
    const result = await runScheduler(
      client,
      [scheduledAdapter(adapters.FDA)],
      { mode: "incremental", limit: 1 },
    );
    assert.equal(result.status, "SKIPPED");
    assert.equal(await client.syncJob.count(), jobs);
  } finally {
    await global.release();
  }
  assert.equal(
    (
      await runScheduler(client, [scheduledAdapter(adapters.FDA)], {
        mode: "incremental",
        limit: 1,
      })
    ).status,
    "SUCCESS",
  );
});
test("Scheduled due/disabled sources make no requests; dry run makes no DB changes", async () => {
  const source = await client.source.findUniqueOrThrow({
    where: { code: "FDA" },
  });
  const adapter = scheduledAdapter(adapters.FDA);
  adapter.client.get = async () => {
    throw new Error("Should not fetch");
  };
  await client.source.update({
    where: { id: source.id },
    data: { enabled: false },
  });
  const disabled = await runScheduler(client, [adapter], {
    mode: "incremental",
    limit: 1,
  });
  assert.equal(disabled.sources[0].health, "DISABLED");
  await client.source.update({
    where: { id: source.id },
    data: { enabled: true, last_sync_at: new Date(), last_status: "HEALTHY" },
  });
  const due = await runScheduler(client, [adapter], {
    mode: "incremental",
    trigger: "scheduled",
    dueOnly: true,
    limit: 1,
  });
  assert.equal(due.sources[0].status, "SKIPPED_NOT_DUE");
  const jobs = await client.syncJob.count(),
    logs = await client.syncLog.count(),
    records = await client.regulation.count();
  const before = await client.source.findUnique({ where: { id: source.id } });
  await runScheduler(client, [scheduledAdapter(adapters.FDA)], {
    mode: "incremental",
    dryRun: true,
    limit: 1,
  });
  assert.equal(await client.syncJob.count(), jobs);
  assert.equal(await client.syncLog.count(), logs);
  assert.equal(await client.regulation.count(), records);
  assert.deepEqual(
    await client.source.findUnique({ where: { id: source.id } }),
    before,
  );
  await assert.rejects(
    runScheduler(client, [adapter], {
      mode: "initial",
      trigger: "scheduled",
      limit: 1,
    }),
    /incremental/,
  );
});

test("single-connection Dashboard and pagination survive queued transactions", async () => {
  let acquired!: () => void;
  const ready = new Promise<void>((resolve) => {
    acquired = resolve;
  });
  const blocker = client.$transaction(async (tx) => {
    acquired();
    await tx.$executeRaw`SELECT pg_sleep(3)`;
  });
  await ready;
  const reads = Promise.all([
    regulationRepository(client).list({ pageSize: 2 }),
    ...Array.from({ length: 6 }, () => getDashboard(client)),
  ]);
  const [, results] = await Promise.all([blocker, reads]);
  assert.equal(results.length, 7);
  const page = results[0] as Awaited<
    ReturnType<ReturnType<typeof regulationRepository>["list"]>
  >;
  assert.ok(page.data.length <= 2);
  const dashboards = results.slice(1) as Awaited<
    ReturnType<typeof getDashboard>
  >[];
  assert.ok(dashboards.every((x) => x.total === dashboards[0].total));
});

test("Phase 6 atomic events, normalization, immutable snapshots and rejected captures", async () => {
  const { changeRepository } =
    await import("../src/server/repositories/change-repository");
  const record = normalizeDocument(
    {
      title: "Phase 6 biologics fixture",
      url: "https://www.ema.europa.eu/phase6-fixture",
      sourcePage: "https://www.ema.europa.eu/",
      type: "Guideline",
      status: "Draft",
      date: "2026-08-01",
      content:
        "Scope\n\nManufacturing process must be validated.\n\nReferences",
      attachments: ["https://www.ema.europa.eu/a.pdf"],
    },
    "EMA",
    () => "GUIDELINE",
    () => "DRAFT",
  ).data;
  assert.equal(await writeRecord(client, "source-ema", record), "new");
  const row = await client.regulation.findFirstOrThrow({
    where: { canonical_url: record.canonical_url },
  });
  const first = await client.regulationVersion.findFirstOrThrow({
    where: { regulation_id: row.id },
  });
  assert.deepEqual(
    (
      await client.changeEvent.findFirstOrThrow({
        where: { regulation_id: row.id },
      })
    ).change_types,
    ["NEW_DOCUMENT"],
  );
  assert.equal(
    await writeRecord(client, "source-ema", {
      ...record,
      content_text:
        "Scope\n\nManufacturing  process must be\nvalidated.\n\nReferences",
      pdf_url: record.pdf_url + "?utm_source=mail",
      canonical_url: record.canonical_url + "?utm_campaign=test",
      attachment_urls: [record.pdf_url + "?token=temporary"],
    }),
    "existing",
  );
  assert.equal(
    await client.regulationVersion.count({ where: { regulation_id: row.id } }),
    1,
  );
  const changed = {
    ...record,
    status: "FINAL" as const,
    content_text:
      "Scope\n\nManufacturing process must be validated twice.\n\nReferences",
  };
  // An isolated historical archive must not change the live version sequence or add an event.
  await client.regulationVersion.create({
    data: {
      regulation_id: row.id,
      version_name: "archive:" + first.content_hash,
      document_url: first.document_url,
      status: first.status,
      content_snapshot: first.content_snapshot,
      content_hash: first.content_hash,
      source_hash: first.source_hash,
      change_detected: "Isolated historical archive fixture",
    },
  });
  assert.equal(await writeRecord(client, "source-ema", changed), "updated");
  assert.equal(await writeRecord(client, "source-ema", changed), "existing");
  const events = await changeRepository(client).list(row.id);
  assert.equal(events.length, 2);
  assert.ok(events[0].change_types.includes("CAPTURE_DIFFERENCE"));
  assert.equal(events[0].severity, "LOW");
  assert.equal(
    (await client.regulation.findUniqueOrThrow({ where: { id: row.id } })).version,
    "2",
  );
  const assessment = await client.changeAssessment.findFirstOrThrow({
    where: { event_id: events[0].id },
  });
  const assessmentKey = {
    event_id_policy_version: {
      event_id: assessment.event_id,
      policy_version: assessment.policy_version,
    },
  };
  await assert.rejects(client.changeAssessment.update({
    where: assessmentKey,
    data: { category: "OVERWRITE" },
  }));
  await assert.rejects(client.changeAssessment.delete({ where: assessmentKey }));
  assert.equal(
    (
      await client.regulationVersion.findUniqueOrThrow({
        where: { id: first.id },
      })
    ).content_snapshot,
    first.content_snapshot,
  );
  const comparison = await changeRepository(client).compare(
    row.id,
    first.id,
    events[0].current_version_id,
  );
  assert.ok(comparison?.change_types.includes("CAPTURE_DIFFERENCE"));
  await assert.rejects(
    writeRecord(client, "source-ema", {
      ...changed,
      content_text: "Please verify you are human",
    }),
  );
  await assert.rejects(
    writeRecord(client, "source-ema", {
      ...changed,
      content_text: "",
      official_summary: null,
    }),
  );
  assert.equal(
    await client.regulationVersion.count({ where: { regulation_id: row.id } }),
    3,
  );
  await assert.rejects(
    client.regulationVersion.delete({ where: { id: first.id } }),
  );
  await assert.rejects(
    client.changeEvent.update({
      where: { id: events[0].id },
      data: { change_summary: "overwrite" },
    }),
  );
  assert.equal(
    await changeRepository(client).version("wrong-regulation", first.id),
    null,
  );
});

test("ICH official metadata-only concept papers remain valid captures", async () => {
  const d = normalizeDocument(
    {
      title: "M1 Concept Paper isolated fixture",
      url: "https://www.ich.org/page/multidisciplinary-guidelines",
      canonicalUrl:
        "https://database.ich.org/sites/default/files/isolated-concept.pdf",
      sourcePage: "https://database.ich.org/",
      type: "Concept Paper",
      status: "",
      attachments: [
        "https://database.ich.org/sites/default/files/isolated-concept.pdf",
      ],
      metadata: {
        parent_guideline_code: "M1",
        file_group: "Endorsed Documents",
        independent_document: true,
      },
    },
    "ICH",
    () => "CONCEPT_PAPER",
    () => "UNKNOWN",
  ).data;
  assert.equal(d.content_text, "");
  assert.equal(await writeRecord(client, "source-ich", d), "new");
  assert.equal(await writeRecord(client, "source-ich", d), "existing");
  const row = await client.regulation.findFirstOrThrow({
    where: { canonical_url: d.canonical_url },
  });
  assert.equal(row.content_text, "");
  assert.equal(
    await client.regulationVersion.count({ where: { regulation_id: row.id } }),
    1,
  );
});

test("Phase 7 workspace watchlist lifecycle, notifications, digest and isolation", async () => {
  const {
    matchSavedRecords,
    sourceHealthNotifications,
    engagementAfterSync,
    watchlistMatches,
  } = await import("../src/server/engagement/service");
  const { notificationRepository, deliver } =
    await import("../src/server/engagement/notifications");
  const { generateDigest } = await import("../src/server/engagement/digest");
  const repo = watchlistRepository(client);
  const w = await repo.create(
    watchlistSchema.parse({
      name: "Phase7 isolated",
      regulators: ["EMA"],
      keywords: ["Phase7 fixture"],
    }),
  );
  await repo.update(w.id, { enabled: false });
  assert.equal((await repo.getById(w.id))?.enabled, false);
  await repo.update(w.id, { enabled: true, description: "edited" });
  assert.equal((await repo.getById(w.id))?.description, "edited");
  const record = normalizeDocument(
    {
      title: "Phase7 fixture",
      attachments: [],
      url: "https://www.ema.europa.eu/phase7-fixture",
      sourcePage: "https://www.ema.europa.eu/",
      type: "Guideline",
      status: "Draft",
      content: "Manufacturing process validation.",
    },
    "EMA",
    () => "GUIDELINE",
    () => "DRAFT",
  ).data;
  await writeRecord(client, "source-ema", record);
  const row = await client.regulation.findFirstOrThrow({
    where: { canonical_url: record.canonical_url },
  });
  const first = await client.regulationVersion.findFirstOrThrow({
    where: { regulation_id: row.id },
  });
  await matchSavedRecords(client, w.id);
  assert.equal(
    await client.notificationEvent.count({ where: { watchlist_id: w.id } }),
    1,
  );
  await writeRecord(client, "source-ema", {
    ...record,
    status: "FINAL",
    content_text: "Manufacturing process must be validated.",
  });
  await matchSavedRecords(client, w.id);
  await matchSavedRecords(client, w.id);
  assert.equal(
    await client.notificationEvent.count({ where: { watchlist_id: w.id } }),
    2,
  );
  assert.equal((await watchlistMatches(client, w.id)).recent.length, 2);
  const pending = await client.notificationEvent.findMany({
    where: { watchlist_id: w.id },
  });
  await deliver(client, pending[0], {
    channel: "IN_APP",
    async send() {
      throw new Error("failure");
    },
  });
  assert.equal(
    (
      await client.notificationEvent.findUniqueOrThrow({
        where: { id: pending[0].id },
      })
    ).delivery_status,
    "FAILED",
  );
  for (const n of pending) await deliver(client, n);
  const notices = notificationRepository(client);
  assert.equal(
    (await notices.list({ watchlist_id: w.id, state: "unread" })).total,
    2,
  );
  await notices.read(pending[0].id);
  assert.equal(
    (await notices.list({ watchlist_id: w.id, state: "read" })).total,
    1,
  );
  await notices.read();
  assert.equal((await notices.stats()).unread, 0);
  assert.equal(
    (await notices.list({ watchlist_id: w.id, severity: "LOW" })).total,
    1,
  );
  await client.digestSettings.upsert({
    where: { id: "workspace" },
    create: { id: "workspace", timezone: "UTC" },
    update: { timezone: "UTC" },
  });
  const today = new Date().toISOString().slice(0, 10);
  const a = await generateDigest(client, today),
    b = await generateDigest(client, today);
  assert.equal(a.id, b.id);
  const summary = b.summary as unknown as {
    new_regulations: { id: string }[];
    updated_regulations: { id: string }[];
    watchlist_counts: Record<string, number>;
  };
  assert.ok(summary.new_regulations.some((r) => r.id === row.id));
  assert.ok(summary.updated_regulations.some((r) => r.id === row.id));
  assert.equal(summary.watchlist_counts[w.id], 2);
  const mockIds = (
    await client.regulation.findMany({
      where: { is_mock: true },
      select: { id: true },
    })
  ).map((r) => r.id);
  assert.ok(summary.new_regulations.every((r) => !mockIds.includes(r.id)));
  assert.equal(
    (
      await client.regulationVersion.findUniqueOrThrow({
        where: { id: first.id },
      })
    ).content_snapshot,
    first.content_snapshot,
  );
  await sourceHealthNotifications(client);
  const n = await client.notificationEvent.count({
    where: { notification_type: "SOURCE_HEALTH" },
  });
  await client.source.update({
    where: { id: "source-ema" },
    data: { last_status: "UNAVAILABLE" },
  });
  await sourceHealthNotifications(client);
  await sourceHealthNotifications(client);
  assert.equal(
    await client.notificationEvent.count({
      where: { notification_type: "SOURCE_HEALTH" },
    }),
    n + 1,
  );
  await client.source.update({
    where: { id: "source-ema" },
    data: { last_status: "HEALTHY" },
  });
  await sourceHealthNotifications(client);
  assert.equal(
    await client.notificationEvent.count({
      where: { notification_type: "SOURCE_HEALTH" },
    }),
    n + 2,
  );
  const fault = new Proxy(client, {
    get(target, key) {
      if (key === "watchlist")
        return {
          findMany: async () => {
            throw new Error("Injected matcher failure");
          },
        };
      return Reflect.get(target, key);
    },
  });
  const result = await engagementAfterSync(fault);
  assert.equal(result.matches, "FAILED");
  // Restore the mocked method on this instance before subsequent operations.
  await repo.remove(w.id);
  assert.equal(await repo.getById(w.id), null);
  assert.equal(
    await client.notificationEvent.count({
      where: { id: { in: pending.map((n) => n.id) } },
    }),
    2,
  );
});

test("Phase7 post-processing persistence failures do not fail regulatory scheduler", async () => {
  const original = client.watchlist.findMany;
  client.watchlist.findMany = () => {
    throw new Error("Injected notification storage outage");
  };
  try {
    const result = await runScheduler(
      client,
      [scheduledAdapter(adapters.FDA)],
      { mode: "incremental", limit: 1 },
    );
    assert.equal(result.status, "SUCCESS");
    assert.equal(result.engagement.matches, "FAILED");
    assert.equal(result.sources[0].status, "SUCCESS");
  } finally {
    client.watchlist.findMany = original;
  }
});

test("performance measurements isolate requests and count real driver queries without SQL", async () => {
  const a = await measure("test.a", () => client.$queryRaw`SELECT 1`);
  const b = await measure("test.b", () => client.$queryRaw`SELECT 2`);
  for (const x of [a, b]) {
    assert.equal(x.metrics.query_count, 1);
    assert.ok(x.metrics.query_ms >= 0);
    assert.ok(x.metrics.acquire_ms >= 0);
    assert.ok(x.metrics.duration_ms >= x.metrics.query_ms);
    assert.ok(!JSON.stringify(x.metrics).includes("SELECT"));
  }
  assert.notEqual(a.metrics.request_id, b.metrics.request_id);
});

test("dashboard display data matches V1.0.0 while evidence stays on detail routes and round trips fall", async () => {
  for (const production of [false, true]) {
    const previous = process.env.NODE_ENV;
    const override = process.env.BIOREG_INCLUDE_MOCK_DATA;
    const cacheOverride = process.env.BIOREG_DISABLE_READ_CACHE;
    process.env.BIOREG_DISABLE_READ_CACHE = "true"; // Measure actual cold SQL, not cache hits.
    (process.env as Record<string, string | undefined>).NODE_ENV = production
      ? "production"
      : "test";
    delete process.env.BIOREG_INCLUDE_MOCK_DATA;
    try {
      const before = await measure("dashboard.reference", () =>
        getDashboardV100(client),
      );
      const after = await measure("dashboard.optimized", () =>
        getDashboard(client),
      );
      const compactCards = (rows: typeof before.value.recent) =>
        rows.map((r) => ({
          ...Object.fromEntries(
            Object.entries(r).filter(
              ([key]) => !["content_text", "attachment_urls"].includes(key),
            ),
          ),
          source_metadata: {},
          versions: [],
        }));
      assert.deepEqual(after.value, {
        ...before.value,
        monitoring: after.value.monitoring,
        recent: compactCards(before.value.recent),
        priority: compactCards(before.value.priority),
        changes: compactCards(before.value.changes),
      });
      assert.ok(
        after.metrics.query_count < before.metrics.query_count * 0.6,
        JSON.stringify({ before: before.metrics, after: after.metrics }),
      );
      assert.equal(after.metrics.query_count, 1);
      console.log(
        "Dashboard SQL count",
        JSON.stringify({
          production,
          before: before.metrics.query_count,
          after: after.metrics.query_count,
        }),
      );
    } finally {
      if (cacheOverride === undefined)
        delete process.env.BIOREG_DISABLE_READ_CACHE;
      else process.env.BIOREG_DISABLE_READ_CACHE = cacheOverride;
      if (previous === undefined)
        delete (process.env as Record<string, string | undefined>).NODE_ENV;
      else
        (process.env as Record<string, string | undefined>).NODE_ENV = previous;
      if (override === undefined) delete process.env.BIOREG_INCLUDE_MOCK_DATA;
      else process.env.BIOREG_INCLUDE_MOCK_DATA = override;
    }
  }
});

test("lightweight page lists preserve display fields and details retain full evidence", async () => {
  const repo = regulationRepository(client);
  const full = await repo.list({ pageSize: 100 });
  const light = await repo.list({ pageSize: 100 }, true);
  assert.deepEqual(light.pagination, full.pagination);
  assert.deepEqual(
    light.data.map((r) => r.id),
    full.data.map((r) => r.id),
  );
  assert.ok(JSON.stringify(light).length < JSON.stringify(full).length);
  for (const r of light.data) {
    const original = full.data.find((x) => x.id === r.id)!;
    assert.equal(r.content_text, undefined);
    assert.deepEqual(
      r.versions.map((v) => v.content_snapshot),
      r.versions.map(() => undefined),
    );
    for (const key of [
      "title_original",
      "title_zh",
      "categories",
      "official_summary",
      "is_mock",
      "publication_date",
      "importance_level",
    ] as const)
      assert.deepEqual(r[key], original[key]);
    const detail = await repo.getById(r.id);
    assert.equal(typeof detail?.content_text, "string");
  }
});
test("compact AI prompt excludes body loading while detailed context retains it", async () => {
  const id = "performance-body-fixture";
  const body = "Long official text ".repeat(10000);
  await client.regulation.create({
    data: { ...data(id), is_mock: false, content_text: body },
  });
  const compact = promptRequest.parse({
    kind: "regulation",
    id,
    level: "compact",
  });
  const blocks = await buildContext(client, compact);
  assert.ok(!JSON.stringify(blocks).includes(body));
  const p = generate(compact, blocks);
  assert.match(p.prompt, /Content omitted by compact context policy/);
  const detailed = await buildContext(client, {
    ...compact,
    level: "detailed",
  });
  assert.equal(detailed.find((b) => b.body)?.data, body);
  const simulatedOld = blocks.map((b) => (b.body ? { ...b, data: body } : b));
  assert.deepEqual(generate(compact, blocks), generate(compact, simulatedOld));
});

test("single-statement list preserves filters, pagination, ordering and official visibility", async () => {
  const cases: Record<string, unknown>[] = [
    {},
    { page: 2, pageSize: 3 },
    { page: 9999 },
    { regulator: "FDA" },
    { regulator: "EMA", sort: "Importance" },
    { sort: "Regulator" },
    { sort: "Recently Updated" },
    { q: "body" },
    { q: "%" },
    { q: "' OR 1=1 --" },
    { categories: "CMC / Quality" },
    { subcategories: "missing" },
    { product_types: "Monoclonal Antibody" },
    { development_stages: "Phase I" },
    { affected_departments: "CMC" },
    { status: "Final" },
    { document_type: "Guideline" },
    { importance_level: "High" },
    { date: "2026-01-01", dateTo: "2026-12-31" },
    { change: "New" },
    { change: "Updated" },
    { is_new: "false" },
    { is_updated: "true" },
    { today: true },
    { updates: true },
    { regulator: "FDA", updates: true, pageSize: 2 },
  ];
  const previous = process.env.NODE_ENV;
  const override = process.env.BIOREG_INCLUDE_MOCK_DATA;
  try {
    for (const mode of ["test", "production"]) {
      (process.env as Record<string, string | undefined>).NODE_ENV = mode;
      delete process.env.BIOREG_INCLUDE_MOCK_DATA;
      for (const input of cases) {
        const query = input;
        const repo = regulationRepository(client);
        const full = await repo.list(query as Parameters<typeof repo.list>[0]);
        const light = await measure("list.compact", () =>
          repo.list(query as Parameters<typeof repo.list>[0], true),
        );
        assert.deepEqual(
          light.value.pagination,
          full.pagination,
          JSON.stringify(input),
        );
        const expected = full.data.map((r) => ({
          ...Object.fromEntries(
            Object.entries(r).filter(
              ([key]) => !["content_text", "attachment_urls"].includes(key),
            ),
          ),
          source_metadata: Object.fromEntries(
            Object.entries(r.source_metadata || {}).filter(
              ([key, value]) =>
                [
                  "guideline_code",
                  "revision",
                  "current_step",
                  "capture_scope",
                  "catalog_excerpt",
                  "official_version",
                ].includes(key) && value != null,
            ),
          ),
          versions: [],
        }));
        assert.deepEqual(light.value.data, expected, JSON.stringify(input));
        assert.equal(light.metrics.query_count, 1);
      }
    }
  } finally {
    if (previous === undefined)
      delete (process.env as Record<string, string | undefined>).NODE_ENV;
    else
      (process.env as Record<string, string | undefined>).NODE_ENV = previous;
    if (override === undefined) delete process.env.BIOREG_INCLUDE_MOCK_DATA;
    else process.env.BIOREG_INCLUDE_MOCK_DATA = override;
  }
});

test("historical unchanged files support bilingual, identifier, body, region and relevance searches", async () => {
  const id = "historical-search-fixture";
  await client.regulation.create({
    data: {
      ...data(id),
      is_mock: false,
      is_new: false,
      is_updated: false,
      title_original: "Stability testing of biological products",
      title_zh: "",
      document_number: "ARCHIVE-1998-Q5C",
      content_text: "Captured historical body: archivalprotein",
      official_summary: "Stability testing",
      publication_date: new Date("1998-01-01"),
      first_detected_at: new Date("1998-01-01"),
    },
  });
  const repo = regulationRepository(client);
  for (const q of [
    "稳定性",
    "stability",
    "ARCHIVE-1998-Q5C",
    "archivalprotein",
  ]) {
    const results = await repo.list(
      { q, sort: "Relevance", pageSize: 100 },
      true,
    );
    assert.ok(
      results.data.some((r) => r.id === id),
      q,
    );
  }
  const results = await repo.list(
    {
      q: "ARCHIVE-1998-Q5C",
      sort: "Relevance",
      region: "United States",
      date: "1990-01-01",
      dateTo: "1999-12-31",
    },
    true,
  );
  assert.equal(results.data[0]?.id, id);
  assert.equal(
    (await repo.getToday({ q: "ARCHIVE-1998-Q5C" }, true)).pagination.total,
    0,
  );
  assert.equal(
    (await repo.getUpdated({ q: "ARCHIVE-1998-Q5C" }, true)).pagination.total,
    0,
  );
  assert.equal(
    (await repo.list({ q: "no-such-archival-document-fixture" }, true))
      .pagination.total,
    0,
  );
});

test("discovery queue retains historical links after they leave a current index", async () => {
  const { retainCatalog } =
    await import("../src/server/connectors/shared/catalog");
  const first = {
    url: "https://www.fda.gov/regulatory-information/search-fda-guidance-documents/historical-test",
    title: "Historical fixture",
    context: "",
  };
  await retainCatalog(client, "source-fda", [first]);
  const rows = await retainCatalog(client, "source-fda", []);
  assert.ok(rows.some((r) => r.url === first.url));
  const before = await client.catalogEntry.count({
    where: { source_id: "source-fda" },
  });
  await retainCatalog(client, "source-fda", [first]);
  assert.equal(
    await client.catalogEntry.count({ where: { source_id: "source-fda" } }),
    before,
  );
});

test("new-file title pipeline imports once, preserves facts/history and can roll back", async () => {
  const id = "title-enrichment-" + randomUUID();
  const original = "Guideline on endotoxin testing for therapeutic proteins";
  const translation = "治疗性蛋白内毒素检验指南";
  await client.regulation.create({
    data: {
      ...data(id),
      title_original: original,
      title_zh: "",
      is_mock: false,
      official_url: "https://www.fda.gov/isolated-enrichment-fixture",
    },
  });
  const beforeVersions = await client.regulationVersion.count();
  const cwd = resolve(".data", "enrichment-test-" + randomUUID());
  mkdirSync(resolve(cwd, ".data"), { recursive: true });
  writeFileSync(
    resolve(cwd, ".data/title-output.json"),
    JSON.stringify([
      {
        id,
        title_original: original,
        translation,
        model: "Qwen/Qwen3-8B-GGUF",
        revision: "7c41481f57cb95916b40956ab2f0b139b296d974",
        issues: [],
      },
    ]),
  );
  const run = (...args: string[]) => {
    const result = spawnSync(
      process.execPath,
      [
        resolve("node_modules/tsx/dist/cli.mjs"),
        resolve("scripts/translate-titles.ts"),
        ...args,
      ],
      {
        cwd,
        env: { ...process.env, DIRECT_URL: testUrl },
        encoding: "utf8",
        windowsHide: true,
      },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
  };
  run("prepare-generated");
  run("import");
  const written = await client.regulation.findUniqueOrThrow({ where: { id } });
  assert.equal(written.title_zh, translation);
  assert.equal(written.title_original, original);
  run("import");
  assert.deepEqual(
    (await client.regulation.findUniqueOrThrow({ where: { id } }))
      .source_metadata,
    written.source_metadata,
  );
  assert.equal(await client.regulationVersion.count(), beforeVersions);
  const batch = (written.source_metadata as Record<string, Prisma.JsonValue>)
    .bioreg_title_translation as Record<string, string>;
  run("rollback", batch.batch);
  assert.equal(
    (await client.regulation.findUniqueOrThrow({ where: { id } })).title_zh,
    "",
  );
  assert.equal(await client.regulationVersion.count(), beforeVersions);
});

test("EMA live catalog fallback remains partial and cannot erase detail facts or create repeat versions", async () => {
 const url='https://www.ema.europa.eu/en/scientific-guidelines/catalog-fallback-fixture';
 const doc={title:'Biological vaccine catalog fixture',url,sourcePage:adapters.EMA.pages[0],type:'',status:'',attachments:[],metadata:{metadata_verified:true,capture_scope:'official_catalog_index'}};
 const adapter: Adapter={code:'EMA',pages:['https://www.ema.europa.eu/catalog-fixture'],client:{get:async(u)=>{if(u===url)throw new Error('official source HTTP 429');return{html:'verified catalog fixture',url:u}}},parseList:()=>[{url,title:doc.title,context:'Biologicals',fallbackDocument:doc}],read:(_h,_u,c)=>normalizeDocument(c.document!,'EMA',()=> 'OTHER',()=> 'UNKNOWN')};
 const first=await syncSource(client,adapter,{mode:'initial',limit:1});
 assert.equal(first.status,'PARTIAL_SUCCESS');assert.equal(first.records_new,1);assert.equal(first.records_failed,1);
 const stored=await client.regulation.findFirstOrThrow({where:{canonical_url:url}});const count=await client.regulationVersion.count({where:{regulation_id:stored.id}});
 await client.regulation.update({where:{id:stored.id},data:{document_number:'VERIFIED-1',official_summary:'Previously captured official detail',status:'FINAL'}});
 const repeat=await syncSource(client,adapter,{mode:'initial',limit:1});assert.equal(repeat.records_new,0);assert.equal(repeat.records_updated,0);
 const after=await client.regulation.findUniqueOrThrow({where:{id:stored.id}});assert.equal(after.document_number,'VERIFIED-1');assert.equal(after.status,'FINAL');assert.equal(await client.regulationVersion.count({where:{regulation_id:stored.id}}),count);
});
