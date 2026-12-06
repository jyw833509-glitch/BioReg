"use client";
import { ChangeEvents, type ChangeView } from "./change-events";
import { SearchScope, type SearchCoverage } from "./search-scope";
import { DocumentFacts } from "./document-facts";
import { VersionSnapshot } from "./version-snapshot";
import { OfficialComparisonPanel, type OfficialComparison } from "./official-comparison";
import { sourceCoverageStatus, syncStatusLabel } from "@/lib/sync-status";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import {
  Activity,
  ArrowRight,
  Bell,
  Bookmark,
  BookOpen,
  Building2,
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock3,
  FileText,
  FlaskConical,
  Globe2,
  LayoutDashboard,
  Menu,
  Radar,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  TrendingUp,
  X,
} from "lucide-react";
import {
  agencies,
  departments,
  documentTypes,
  products,
  stages,
  statuses,
  topics,
} from "@/lib/data";
const AITools = dynamic(() => import("./ai-tools").then((m) => m.AITools));
const Reports = dynamic(() => import("./reports").then((m) => m.Reports));
import type { Regulation, Agency } from "@/lib/types";
import { SyncStatus } from "./sync-status";
import type {
  DashboardView,
  Pagination,
  SourceView,
  LogView,
  WatchlistView,
} from "@/lib/view-types";
import { DatabaseList } from "./database-list";
import { FavoriteRegulations } from "./favorite-regulations";
import { EngagementPanel } from "./engagement-panel";
import { WatchlistEditor } from "./watchlist-editor";
import { NavigationLink } from "./navigation-link";

import { usePreference } from "@/lib/preferences";
const nav = [
  ["dashboard", "Overview", "总览", LayoutDashboard],
  ["today", "Today", "今日动态", CalendarDays],
  ["regulations", "Regulations", "法规数据库", BookOpen],
  ["updates", "Updates", "法规更新", Activity],
  ["notifications", "Notifications", "站内通知", Bell],
  ["digest", "Digest", "每周汇总", CalendarDays],
  ["watchlist", "Watchlist", "我的关注", Bookmark],
  ["topics", "Topics", "主题分类", FlaskConical],
  ["agencies", "Agencies", "监管机构", Building2],
  ["reports", "Reports", "情报报告", FileText],
  ["ai-tools", "AI Tools", "AI 辅助工具", Sparkles],
  ["settings", "Settings", "设置", Settings],
] as const;
function href(page: string) {
  return page === "dashboard" ? "/" : `/${page}`;
}
export function AgencyBadge({ agency }: { agency: string }) {
  return (
    <span className={`agency agency-${agency.toLowerCase()}`}>{agency}</span>
  );
}
export function StatusBadge({ status }: { status: string }) {
  return (
    <span
      className={`badge ${["Final", "Effective"].includes(status) ? "green" : "neutral"}`}
    >
      {status === "Unknown" ? "状态待核实" : status}
    </span>
  );
}
export function ImportanceBadge({ importance }: { importance: string }) {
  return (
    <span className={`badge importance-${importance.toLowerCase()}`}>
      <span className="dot" />
      {importance}
    </span>
  );
}
export function RegulationCard({
  record: r,
  saved,
  onSave,
  onExplain,
}: {
  record: Regulation;
  saved: boolean;
  onSave: () => void;
  onExplain: () => void;
}) {
  return (
    <article className="reg-card">
      <div className="card-meta">
        <AgencyBadge agency={r.regulator} />
        <span>{r.document_type}</span>
        <span className="meta-date">
          {r.publication_date || r.publication_date_raw || "日期未提供"}
        </span>
        <button
          className={`icon-btn ${saved ? "saved" : ""}`}
          aria-label={saved ? "取消收藏" : "收藏法规"}
          onClick={onSave}
        >
          <Bookmark size={17} fill={saved ? "currentColor" : "none"} />
        </button>
      </div>
      <Link className="record-title" href={`/regulations/${r.id}`}>
        {r.title_zh || r.title_original}
      </Link>
      <p className="original">{r.title_original}</p>
      <DocumentFacts record={r} />
      <div className="tags">
        <ImportanceBadge importance={r.importance_level} />
        <StatusBadge status={r.status} />
        <span className="tag">{r.categories[0]}</span>
      </div>
      <p className="record-summary">
        {r.summary_zh || r.official_summary || "官方摘要未提供"}
      </p>
      <footer>
        {(r.official_url || r.pdf_url) && (
          <a
            className="button"
            href={(r.pdf_url || r.official_url)!}
            target="_blank"
            rel="noopener noreferrer"
          >
            查看官方原文 ↗
          </a>
        )}
        <Link
          className="text-btn"
          href={`/regulations/${r.id}#version-history`}
        >
          版本与变更记录
        </Link>
        <span className={r.is_updated ? "updated" : "new"}>
          <span className="dot" />
          {r.is_updated ? "Updated" : "New"}{" "}
          <span className="mock-small">
            · {r.is_mock ? "Mock" : "Real Official Data"}
          </span>
        </span>
        <button className="text-btn" onClick={onExplain}>
          <Sparkles size={14} /> AI Explain
        </button>
        <Link className="text-btn detail-link" href={`/regulations/${r.id}`}>
          查看详情 <ArrowRight size={14} />
        </Link>
      </footer>
    </article>
  );
}
export function AIExplainModal({
  records,
  onClose,
}: {
  records: Regulation[];
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => d?.close();
  }, []);
  return (
    <dialog ref={ref} className="ai-modal" onCancel={onClose}>
      <button className="button" onClick={onClose}>
        关闭
      </button>
      <p>选择法规进入完整上下文工作台：</p>
      {records.map((r) => (
        <p key={r.id}>
          <Link
            href={
              "/ai-tools#" +
              new URLSearchParams({
                kind: "regulation",
                id: r.id,
                template: "explain",
              })
            }
            onClick={onClose}
          >
            {r.title_original} · AI Explain
          </Link>
        </p>
      ))}
    </dialog>
  );
}
export function FilterBar({
  records,
  filters,
  onChange,
}: {
  records: Regulation[];
  filters: Record<string, string>;
  onChange: (key: string, value: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const fields = [
    ["regulator", "来源", [...agencies, "PMDA", "USP", "EDQM"]],
    [
      "region",
      "地区",
      [
        "United States",
        "European Union",
        "Europe",
        "China",
        "Japan",
        "International",
      ],
    ],
    ["categories", "主题领域", topics],
    ["product_types", "产品类型", products],
    ["status", "法规状态", statuses],
    ["importance_level", "重要程度", ["Critical", "High", "Medium", "Low"]],
    [
      "subcategories",
      "子分类",
      Array.from(new Set(records.flatMap((r) => r.subcategories))),
    ],
    ["development_stages", "研发阶段", stages],
    ["affected_departments", "影响部门", departments],
    ["document_type", "文件类型", documentTypes],
    ["change", "变化类型", ["New", "Updated"]],
  ] as const;
  return (
    <div className="filter-bar">
      {fields
        .slice(0, expanded ? fields.length : 5)
        .map(([key, label, values]) => (
          <select
            aria-label={label}
            key={key}
            value={filters[key] || ""}
            onChange={(e) => onChange(key, e.target.value)}
          >
            <option value="">{label} · 全部</option>
            {values.map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        ))}
      <button className="button" onClick={() => setExpanded(!expanded)}>
        <SlidersHorizontal size={14} />
        {expanded ? "收起" : "更多筛选"}
      </button>
      {expanded && (
        <label>
          截止发布日期{" "}
          <input
            aria-label="截止发布日期"
            type="date"
            value={filters.dateTo || ""}
            onChange={(e) => onChange("dateTo", e.target.value)}
          />
        </label>
      )}
      {expanded && (
        <select
          aria-label="生效信息"
          value={filters.effect || ""}
          onChange={(e) => onChange("effect", e.target.value)}
        >
          <option value="">生效信息 · 全部</option>
          <option value="not-yet-effective">所载生效日未到</option>
          <option value="effective">已标明生效</option>
          <option value="unspecified">未提供生效信息</option>
        </select>
      )}
      {expanded && (
        <label className="date-label">
          发布于{" "}
          <input
            aria-label="起始发布日期"
            type="date"
            value={filters.date || ""}
            onChange={(e) => onChange("date", e.target.value)}
          />{" "}
          之后
        </label>
      )}
      {Object.values(filters).some(Boolean) && (
        <button className="text-btn" onClick={() => onChange("*", "")}>
          清除筛选
        </button>
      )}
    </div>
  );
}
export function Workspace({
  searchCoverage = [],
  changeEvents = [],
  officialPairs = [],
  page,
  record,
  initialQuery,
  initialFilters,
  regulations,
  syncLogs,
  databaseKind,
  dashboard,
  topicCounts,
  sources,
  watchlists,
  pageInfo,
  initialSort,
}: {
  searchCoverage?: SearchCoverage[];
  changeEvents?: ChangeView[];
  officialPairs?: OfficialComparison[];
  page: string;
  record?: Regulation;
  initialQuery: string;
  initialFilters: Record<string, string>;
  regulations: Regulation[];
  syncLogs: LogView[];
  databaseKind: string;
  dashboard: DashboardView | null;
  topicCounts: Record<string, number>;
  sources: SourceView[];
  watchlists: WatchlistView[];
  pageInfo: Pagination;
  initialSort: string;
}) {
  const router = useRouter();
  const agencies = dashboard
    ? (Object.keys(dashboard.sourceHealthSummary).sort() as Agency[])
    : sources.map((s) => s.code as Agency);
  const [mobile, setMobile] = useState(false);
  const [query, setQuery] = useState(initialQuery);

  const [saved, setSaved] = usePreference("bioreg-saved");
  const [ai, setAi] = useState<Regulation[] | null>(null);

  const [toast, setToast] = useState("");
  function save(id: string) {
    const next = saved.includes(id)
      ? saved.filter((x) => x !== id)
      : [...saved, id];
    try {
      setSaved(next);
    } catch {
      setToast("浏览器存储不可用，收藏仅在当前页面有效。");
    }
  }
  const DEMO_DATE = dashboard?.date ?? new Date().toISOString().slice(0, 10);

  const latest = dashboard?.recent ?? [];
  const updates = dashboard?.changes ?? [];
  const high = dashboard?.priority ?? [];
  const active = nav.find((n) => n[0] === page)!;
  function cards(list: Regulation[]) {
    return (
      <div className="cards-grid">
        {list.map((r) => (
          <RegulationCard
            key={r.id}
            record={r}
            saved={saved.includes(r.id)}
            onSave={() => save(r.id)}
            onExplain={() => setAi([r])}
          />
        ))}
      </div>
    );
  }
  return (
    <div className="app-shell">
      <aside className={`sidebar ${mobile ? "mobile-open" : ""}`}>
        <Link href="/" className="brand">
          <span className="brand-icon">
            <Radar size={27} />
          </span>
          <span>
            BioReg <b>Radar</b>
            <small>REGULATORY INTELLIGENCE</small>
          </span>
        </Link>
        <div className="workspace-label">
          WORKSPACE <span>V1.0.0</span>
        </div>
        <nav>
          {nav.map(([key, label, zh, Icon], i) => (
            <NavigationLink
              key={key}
              onClick={() => setMobile(false)}
              className={`${page === key ? "active" : ""} ${i === 7 ? "nav-divider" : ""}`}
              href={href(key)}
            >
              <Icon size={18} />
              <span>
                {label}
                <small>{zh}</small>
              </span>
              {key === "today" && (
                <b className="nav-count">{dashboard?.todayTotal ?? ""}</b>
              )}
              {key === "updates" && <span className="nav-dot" />}
            </NavigationLink>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="source-health">
            <ShieldCheck size={18} />
            <span>
              官方来源优先<small>可追溯 · 可比较 · 可关注</small>
            </span>
          </div>
        </div>
      </aside>
      {mobile && (
        <button
          className="scrim"
          aria-label="关闭导航"
          onClick={() => setMobile(false)}
        />
      )}
      <div className="main-shell">
        <header className="topbar">
          <button
            className="icon-btn mobile-menu"
            onClick={() => setMobile(!mobile)}
            aria-label="打开导航"
          >
            <Menu />
          </button>
          <div className="breadcrumb">
            {record ? "工作区" : "Workspace"} <ChevronRight size={13} />
            <strong>{record ? "法规详情" : active[1]}</strong>
          </div>
          <form
            className="global-search"
            onSubmit={(e) => {
              e.preventDefault();
              router.push(
                `/regulations?q=${encodeURIComponent(query)}&sort=Relevance`,
              );
            }}
          >
            <Search size={16} />
            <input
              aria-label="全局搜索"
              placeholder="搜索法规、关键词、文件编号…"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
              }}
            />
            <kbd>↵</kbd>
          </form>
          <span className="avatar small">BR</span>
        </header>
        <main>
          {!record && <div className="page-heading">
            <div>
              <div className="eyebrow">BIOLOGICS REGULATORY INTELLIGENCE</div>
              <h1>
                {record
                  ? "法规详情"
                  : page === "dashboard"
                    ? "全球法规，一览掌握"
                    : active[2]}
                {page === "dashboard" && dashboard && dashboard.total === 0 && (
                  <section className="empty-state">
                    <h2>No regulatory records available yet.</h2>
                    <p>
                      Real regulatory sources will be connected in later phases.
                    </p>
                  </section>
                )}
                {page === "dashboard" && dashboard && (
                  <span className="live-label">
                    {dashboard.monitoring?.label || "同步状态待核实"}
                  </span>
                )}
              </h1>
              <p>
                {record
                  ? "官方信息、主题标签与历史版本"
                  : page === "dashboard"
                    ? "聚合全球生物药监管动态，让每一次决策都有据可依。"
                    : page === "reports"
                      ? "按机构、时间和主题整理已收录法规，支持报告预览与导出。"
                      : `${active[1]} · 全球生物药研发、注册与生命周期情报`}
              </p>
            </div>
            <div className="heading-actions">
              <span className="date-chip">
                <CalendarDays size={15} />
                {DEMO_DATE} <small>UTC</small>
              </span>
            </div>
          </div>}
          {page === "dashboard" && dashboard && (
            <>
              <section className="panel sync-overview">
                <h2>来源状态与核查范围</h2>
                <p>
                  最近任务启动： {dashboard.lastGlobalSync || "尚未运行"}
                </p>
                <p>
                  最近任务执行结果：{" "}
                  <strong>
                    {syncStatusLabel(dashboard.latestSyncResult)} ·{" "}
                    {dashboard.latestSyncResult}
                  </strong>
                </p>
                <p>
                  各来源抓取整体状态：{" "}
                  <strong>
                    {syncStatusLabel(
                      sourceCoverageStatus(dashboard.sourceHealthSummary),
                    )}
                  </strong>{" "}
                  （最近一次单来源任务成功，不代表所有来源均完成）
                </p>
                <p>
                  Healthy Sources: <strong>{dashboard.healthySources}</strong> ·
                  Degraded Sources: <strong>{dashboard.degradedSources}</strong>
                </p>
                <div className="sync-health-list">
                  {Object.entries(dashboard.sourceHealthSummary).map(
                    ([source, health]) => (
                      <Link
                        href={`/agencies#source-${source}`}
                        key={source}
                        className={`health-badge health-${health.toLowerCase()}`}
                      >
                        {source} · {health}
                      </Link>
                    ),
                  )}
                </div>
                <p className="muted">
                  DEGRADED 表示当前运行受限，历史法规继续保留。
                </p>
                {dashboard.monitoring && (
                  <div className="notice">
                    <p>
                      重点监测 EMA／FDA 抗体、生物类似药及相关 CMC 文件：
                      {dashboard.monitoring.focusTotal} 条；24 小时内正文核查{" "}
                      {dashboard.monitoring.checked} 条，超过 72
                      小时或尚无成功正文核查 {dashboard.monitoring.overdue}{" "}
                      条，最近核查未完成 {dashboard.monitoring.incomplete} 条。
                    </p>
                    <p>
                      重点文件每 6 小时调度，成功后 24 小时到期复查，失败后 6
                      小时重试；其余来源每周轮转。仅覆盖已收录及已发现目录，不代表机构全量覆盖。
                    </p>
                    {!!dashboard.monitoring.staleSources.length && (
                      <p>
                        来源调度已超期：
                        {dashboard.monitoring.staleSources.join("、")}。
                      </p>
                    )}
                    <details>
                      <summary>查看重点文件最近成功时间及受限原因</summary>
                      {dashboard.monitoring.items.map((r) => (
                        <p key={r.id}>
                          <Link href={`/regulations/${r.id}`}>
                            {r.agency} · {r.title}
                          </Link>
                          <br />
                          最近正文核查成功：{r.lastSuccess || "尚无"}
                          {r.overdue ? " · 超期／尚未建立基线" : ""}
                          {r.reason ? ` · ${r.reason}` : ""}
                        </p>
                      ))}
                    </details>
                  </div>
                )}
              </section>
              <div className="kpi-grid">
                {[
                  [
                    "今日新增",
                    dashboard.todayNew,
                    FileText,
                    "new",
                    "当日首次发现",
                  ],
                  [
                    "今日资料更新",
                    dashboard.todayUpdated,
                    Activity,
                    "updated",
                    "含资料补齐，修订另行核实",
                  ],
                  [
                    "高优先级",
                    dashboard.highPriority,
                    TrendingUp,
                    "priority",
                    "需要重点关注",
                  ],
                  [
                    "监管机构",
                    dashboard.monitoredAgencies,
                    Globe2,
                    "agency",
                    "已配置来源",
                  ],
                ].map(([label, value, Icon, color, sub]) => {
                  const I = Icon as typeof FileText;
                  return (
                    <div className="kpi" key={String(label)}>
                      <div className="kpi-label">
                        {String(label)}
                        <span className={`kpi-icon ${color}`}>
                          <I size={18} />
                        </span>
                      </div>
                      <strong>
                        {String(value)}
                        <span>{label === "监管机构" ? "家" : "条"}</span>
                      </strong>
                      <small>
                        <span className="dot" />
                        {String(sub)}
                        <em>数据库统计</em>
                      </small>
                    </div>
                  );
                })}
              </div>
              <div className="mini-stats">
                <span>
                  Draft Guidance <b>{dashboard.draft}</b>
                </span>
                <span>
                  Final Guidance <b>{dashboard.final}</b>
                </span>
                <span>
                  This Week <b>{dashboard.thisWeek}</b>
                </span>
                <span>
                  <Clock3 size={14} /> Last Sync{" "}
                  <b>{dashboard.lastSync?.slice(11, 16) || "尚未同步"}</b>
                </span>
              </div>
              <div className="dashboard-columns">
                <div>
                  <div className="section-head">
                    <div>
                      <h2>
                        <span className="section-marker" />
                        今日重点法规{" "}
                        <span className="count">{dashboard.todayHigh}</span>
                      </h2>
                      <p>值得关注的重要监管动态</p>
                    </div>
                    <Link href="/today" className="text-btn">
                      查看全部 <ArrowRight size={14} />
                    </Link>
                  </div>
                  {cards(high)}
                  <div className="section-head lower">
                    <div>
                      <h2>最近法规</h2>
                      <p>持续关注生物药研发全生命周期</p>
                    </div>
                    <Link className="text-btn" href="/regulations">
                      法规数据库 <ArrowRight size={14} />
                    </Link>
                  </div>
                  <div className="recent-table">
                    {latest.slice(0, 4).map((r) => (
                      <Link key={r.id} href={`/regulations/${r.id}`}>
                        <AgencyBadge agency={r.regulator} />
                        <span>
                          {r.title_zh || r.title_original}
                          <small>
                            {r.document_type} ·{" "}
                            {r.is_mock ? "Mock" : "Official"}
                          </small>
                        </span>
                        <span className="table-date">
                          {r.publication_date
                            ? r.publication_date.slice(5)
                            : r.publication_date_raw || "未提供"}
                        </span>
                        <ChevronRight size={15} />
                      </Link>
                    ))}
                  </div>
                </div>
                <div className="right-column">
                  <section className="panel">
                    <div className="section-head">
                      <h2>机构分布</h2>
                      <span className="muted">全部法规</span>
                    </div>
                    <div className="donut-wrap">
                      <div
                        className="donut"
                        style={{
                          background: !dashboard.total
                            ? "#e8edf5"
                            : "conic-gradient(" +
                              agencies
                                .map((a, i) => {
                                  const colors = [
                                    "#5686e8",
                                    "#8c8edc",
                                    "#dfa189",
                                    "#e3bc82",
                                    "#81b9a6",
                                  ];
                                  const start = agencies
                                    .slice(0, i)
                                    .reduce(
                                      (n, x) =>
                                        n + (dashboard.byAgency[x] || 0),
                                      0,
                                    );
                                  return (
                                    colors[i] +
                                    " " +
                                    (dashboard.total
                                      ? (start / dashboard.total) * 100
                                      : 0) +
                                    "% " +
                                    (dashboard.total
                                      ? ((start +
                                          (dashboard.byAgency[a] || 0)) /
                                          dashboard.total) *
                                        100
                                      : 0) +
                                    "%"
                                  );
                                })
                                .join(",") +
                              ")",
                        }}
                      >
                        <div>
                          <strong>{dashboard.total}</strong>
                          <small>法规</small>
                        </div>
                      </div>
                    </div>
                    <div className="agency-legend">
                      {agencies.map((a, i) => (
                        <Link href={`/regulations?agency=${a}`} key={a}>
                          <span className={`legend-dot legend-${i}`} />
                          {a}
                          <b>{dashboard.byAgency[a] || 0}</b>
                          <small>
                            {dashboard.total
                              ? Math.round(
                                  ((dashboard.byAgency[a] || 0) /
                                    dashboard.total) *
                                    100,
                                )
                              : 0}
                            %
                          </small>
                        </Link>
                      ))}
                    </div>
                  </section>
                  <section className="panel">
                    <div className="section-head">
                      <h2>主题分布</h2>
                      <Link href="/topics" aria-label="全部主题">
                        <ArrowRight size={15} />
                      </Link>
                    </div>
                    {topics.map((t) => (
                      <Link
                        href={`/regulations?topic=${encodeURIComponent(t)}`}
                        className="topic-bar"
                        key={t}
                      >
                        <span>
                          {t}
                          <b>{dashboard.byTopic[t] || 0}</b>
                        </span>
                        <div>
                          <i
                            style={{
                              width: `${((dashboard.byTopic[t] || 0) / Math.max(1, ...Object.values(dashboard.byTopic))) * 100}%`,
                            }}
                          />
                        </div>
                      </Link>
                    ))}
                  </section>
                  <section className="ai-callout">
                    <Sparkles size={21} />
                    <h3>从法规到洞察</h3>
                    <p>基于文件生成专业提示词，在您熟悉的 AI 平台深入解读。</p>
                    <Link href="/ai-tools">
                      探索 AI 工具 <ArrowRight size={14} />
                    </Link>
                  </section>
                </div>
              </div>
              <div className="bottom-grid">
                <section className="panel">
                  <div className="section-head">
                    <h2>最近法规变化</h2>
                    <Link href="/updates" className="text-btn">
                      全部更新 <ArrowRight size={14} />
                    </Link>
                  </div>
                  {updates.slice(0, 3).map((r) => (
                    <Link
                      className="change-row"
                      key={r.id}
                      href={`/regulations/${r.id}`}
                    >
                      <span className="change-icon">
                        <Activity size={16} />
                      </span>
                      <div>
                        {r.title_zh || r.title_original}
                        <small>
                          {r.regulator} ·{" "}
                          {r.versions[0]?.change_detected || "New"} ·{" "}
                          {r.is_mock ? "Mock" : "Official"}
                        </small>
                      </div>
                      <ChevronRight size={14} />
                    </Link>
                  ))}
                </section>
                <section className="panel">
                  <div className="section-head">
                    <h2>文件类型分布</h2>
                    <FileText size={17} />
                  </div>
                  <div className="type-grid">
                    {Object.keys(dashboard.byDocumentType).map((t) => (
                      <span key={t}>
                        {t}
                        <b>{dashboard.byDocumentType[t] || 0}</b>
                      </span>
                    ))}
                  </div>
                </section>
              </div>
            </>
          )}
          {page === "regulations" && !record && (
            <SearchScope
              query={initialQuery}
              source={initialFilters.regulator}
              coverage={searchCoverage}
            />
          )}
          {["today", "regulations"].includes(page) && !record && (
            <DatabaseList
              key={JSON.stringify([
                initialFilters,
                initialQuery,
                pageInfo,
                initialSort,
              ])}
              records={regulations}
              pagination={pageInfo}
              filters={initialFilters}
              initialQuery={initialQuery}
              initialSort={initialSort}
              page={page}
              saved={saved}
              onSave={save}
              onExplain={(r) => setAi([r])}
            />
          )}
          {["today", "digest", "notifications", "settings"].includes(page) && (
            <EngagementPanel page={page} />
          )}
          {page === "watchlist" && (
            <>
              <WatchlistEditor items={watchlists} />
              <FavoriteRegulations
                saved={saved}
                onSave={save}
                onExplain={(r) => setAi([r])}
              />
            </>
          )}
          {record && (
            <>
              <Link href="/regulations" className="text-btn">
                <ChevronLeft size={15} />
                返回法规数据库
              </Link>
              <section className="panel detail-panel compact-detail">
                <header>
                  <h1>{record.title_zh || record.title_original}</h1>
                  {record.title_zh && record.title_zh !== record.title_original && <>
                    <p className="detail-original">{record.title_original}</p>
                    <p className="title-provenance">{["official_catalog", "official_publication"].includes(String((record.source_metadata?.bioreg_title_translation as Record<string, unknown> | undefined)?.method || (record.source_metadata?.bioreg_title_label as Record<string, unknown> | undefined)?.method)) ? "官方机构公开中文标题" : "BioReg 中文参考译名 · 非官方译文"}</p>
                  </>}
                  <div className="detail-meta">
                    <AgencyBadge agency={record.regulator} />
                    {record.document_number && <span>编号：{record.document_number}</span>}
                    <span>发布日期：{record.publication_date || record.publication_date_raw || "尚未核实"}</span>
                    <span>状态：{{Draft:"征求意见稿",Revised:"已修订","Under Consultation":"征求意见中",Final:"正式发布",Effective:"已生效",Withdrawn:"已撤回",Superseded:"已被替代",Archived:"已归档",Unknown:"状态待核实"}[record.status] || "状态待核实"}</span>
                  </div>
                  {(record.effective_date || ["Withdrawn", "Superseded", "Effective"].includes(record.status)) && <p className="detail-status">{record.effective_date ? `所载生效日期：${record.effective_date}${record.effective_date > new Date().toISOString().slice(0,10) ? "（尚未到达）" : ""}` : record.status === "Withdrawn" ? "已撤回" : record.status === "Superseded" ? "已被替代" : "已生效"}</p>}
                </header>
                {(record.summary_zh || record.official_summary) && <section className="detail-summary">
                  <h2>摘要</h2>
                  {record.official_summary && <><p className="muted">官方摘要（原文）</p><p>{record.official_summary}</p></>}
                  {record.summary_zh && (!(record.source_metadata?.bioreg_summary_translation) || (record.source_metadata.bioreg_summary_translation as Record<string, unknown>).original === record.official_summary) && <><p className="muted">{record.source_metadata?.bioreg_summary_translation ? "中文译文 · AI 辅助翻译，非官方译文，请结合原文核对" : "BioReg 中文摘要 · 非监管机构原文"}</p><p>{record.summary_zh}</p></>}
                </section>}
                <div className="heading-actions">
                  <button
                    className="button primary"
                    onClick={() => setAi([record])}
                  >
                    <Sparkles size={16} />
                    AI 解读
                  </button>
                  <button className="button" onClick={() => save(record.id)}>
                    <Bookmark size={16} />
                    {saved.includes(record.id) ? "已收藏" : "收藏法规"}
                  </button>
                  {record.official_url ? (
                    <a
                      className="button"
                      href={record.official_url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      查看官方原文 ↗
                    </a>
                  ) : (
                    <button className="button" disabled>
                      官方原文暂不可用
                    </button>
                  )}
                  {record.pdf_url && record.pdf_url !== record.official_url && (
                    <a
                      className="button"
                      href={record.pdf_url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      官方 PDF ↗
                    </a>
                  )}
                  {!record.pdf_url && <span className="muted">未收录独立官方 PDF</span>}
                </div>

                {record.versions.length > 0 && <section id="version-history" className="detail-history">
                  <h2>变更历史</h2>
                  <p className="muted">系统记录版本与变化检测，不代表官方文件版次。</p>
                  <OfficialComparisonPanel pairs={officialPairs} regulationId={record.id} />
                  {[...record.versions].filter(v => !v.version_name.startsWith("archive:")).sort((a,b)=>Number(b.version_name)-Number(a.version_name)).map((v,index)=><details className="detail-version" key={v.id} open={index===0}>
                    <summary>系统记录版本 v{v.version_name}{index===0 ? " · 最近记录" : ""}</summary>
                    <p>检测时间：{v.detected_at}</p>
                    {changeEvents.some(e=>e.current_version.version_name===v.version_name) && <ChangeEvents compact events={changeEvents.filter(e=>e.current_version.version_name===v.version_name)} />}
                    {v.content_snapshot && <VersionSnapshot snapshot={v.content_snapshot} currentSummary={record.official_summary} currentSummaryZh={record.summary_zh} />}
                  </details>)}
                </section>}
                <details className="detail-more"><summary>更多信息</summary>
                {(record.issuing_offices?.length || record.docket_number) ? <dl className="info-grid">
                  {!!record.issuing_offices?.length && <div><dt>发布部门</dt><dd>{record.issuing_offices.join("；")}</dd></div>}
                  {record.docket_number && <div><dt>案卷编号</dt><dd>{record.docket_number}</dd></div>}
                </dl> : null}
                <details>
                  <summary>收录与版本信息</summary>
                  <p className="muted">
                    系统记录版本用于追踪 BioReg
                    收录变化，不代表官方文件版本。收录及检查时间不代表官方发布日期。
                  </p>
                  <dl className="info-grid">
                    {[
                      ["系统记录版本", `v${record.version}`],
                      ["首次收录时间", record.first_detected_at],
                      ["最近检查时间", record.last_checked_at],
                    ]
                      .filter(([, v]) => Boolean(v))
                      .map(([k, v]) => (
                        <div key={k}>
                          <dt>{k}</dt>
                          <dd>{v}</dd>
                        </div>
                      ))}
                  </dl>
                </details>
                {!!record.attachment_urls?.filter(url => url !== record.official_url && url !== record.pdf_url).length && (
                  <h2>其他官方附件</h2>
                )}
                <div className="tags">
                  {[...new Set(record.attachment_urls || [])].filter(url => url !== record.official_url && url !== record.pdf_url).map((url) => (
                    <a
                      key={url}
                      className="button"
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      官方附件 ↗
                    </a>
                  ))}
                </div>
                <h2>分类标签</h2>
                {[
                  ["主题分类", record.categories],
                  ["细分主题", record.subcategories],
                  ["产品类型", record.product_types],
                  ["研发阶段", record.development_stages],
                  ["相关部门", record.affected_departments],
                ].filter(([, values]) => (values as string[]).length > 0).map(([k, values]) => (
                  <div className="tag-detail" key={String(k)}>
                    <span>{k}</span>
                    <div className="tags">
                      {(values as string[]).map((v) => (
                        <span className="tag" key={v}>
                          {v}
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
                <DocumentFacts record={record} detailed />

                </details>
              </section>
            </>
          )}
          {page === "updates" && (
            <>
              <ChangeEvents events={changeEvents} />
              <div className="notice">
                Official Fact：法规原文及状态来自官网。BioReg Change
                Detection：变化类型、差异及严重程度由系统规则生成。
              </div>
              <DatabaseList
                key={JSON.stringify([
                  initialFilters,
                  initialQuery,
                  pageInfo,
                  initialSort,
                ])}
                records={regulations}
                pagination={pageInfo}
                filters={initialFilters}
                initialQuery={initialQuery}
                initialSort={initialSort}
                page={page}
                saved={saved}
                onSave={save}
                onExplain={(r) => setAi([r])}
              />
            </>
          )}
          {page === "topics" && (
            <div className="topic-grid">
              {topics.map((t, i) => (
                <Link
                  className="panel topic-tile"
                  href={`/regulations?topic=${encodeURIComponent(t)}`}
                  key={t}
                >
                  <span className="tile-number">0{i + 1}</span>
                  <FlaskConical size={24} />
                  <h2>{t}</h2>
                  <p>{topicCounts[t] || 0} 条法规</p>
                  <ArrowRight size={18} />
                </Link>
              ))}
            </div>
          )}
          {page === "agencies" && (
            <div className="topic-grid">
              {agencies.map((a) => (
                <section className="panel" key={a} id={`source-${a}`}>
                  <AgencyBadge agency={a} />
                  <h2>
                    {
                      {
                        FDA: "美国食品药品监督管理局",
                        EMA: "欧洲药品管理局",
                        NMPA: "国家药品监督管理局",
                        CDE: "国家药监局药品审评中心",
                        ICH: "国际人用药品注册技术协调会",
                        PMDA: "日本医药品医疗器械综合机构",
                        USP: "美国药典",
                        EDQM: "欧洲药典 / EDQM",
                      }[a]
                    }
                  </h2>
                  <p>
                    {sources.find((s) => s.code === a)?.official_count || 0}{" "}
                    条官方法规
                  </p>
                  <p>
                    Health:{" "}
                    <strong>
                      {sources.find((s) => s.code === a)?.health ||
                        "UNAVAILABLE"}
                    </strong>
                  </p>
                  <p>
                    Last Sync:{" "}
                    {sources.find((s) => s.code === a)?.last_sync_at ||
                      "尚未尝试同步"}
                  </p>
                  <p>
                    最近完整成功时间：{" "}
                    {sources.find((s) => s.code === a)?.last_success_at ||
                      "尚无成功记录"}
                  </p>
                  <p>
                    Last Failure:{" "}
                    {sources.find((s) => s.code === a)?.last_failure_at || "无"}
                  </p>
                  <p>
                    Latest Regulation:{" "}
                    {sources.find((s) => s.code === a)?.latest_regulation ? (
                      <Link
                        href={
                          "/regulations/" +
                          sources.find((s) => s.code === a)!.latest_regulation!
                            .id
                        }
                      >
                        {
                          sources.find((s) => s.code === a)!.latest_regulation!
                            .title_original
                        }
                      </Link>
                    ) : (
                      "暂无官方记录"
                    )}
                  </p>
                  <p className="source-status">
                    <span className="dot" /> 最近抓取结果：{" "}
                    {syncStatusLabel(
                      sources.find((s) => s.code === a)?.sync_status ||
                        "NOT_RUN",
                    )}
                  </p>
                  <p>
                    本批检查文件：
                    {sources.find((s) => s.code === a)?.sync_records_found ||
                      0}{" "}
                    · 未完成入口/文件：
                    {sources.find((s) => s.code === a)?.sync_records_failed ||
                      0}
                  </p>
                  {sources.find((s) => s.code === a)?.sync_error && (
                    <details className="notice" open>
                      <summary>
                        失败原因与受影响范围（
                        {sources.find((s) => s.code === a)?.sync_error_kind ||
                          "UNKNOWN"}
                        ）
                      </summary>
                      <ul>
                        {sources
                          .find((s) => s.code === a)
                          ?.sync_error?.split("\n")
                          .map((error, i) => (
                            <li key={i} style={{ overflowWrap: "anywhere" }}>
                              {error}
                            </li>
                          ))}
                      </ul>
                      <p>
                        以上入口未完成；其他成功入库文件及历史版本继续保留。当前目录不代表完整机构档案。
                      </p>
                    </details>
                  )}
                  <Link href={`/regulations?agency=${a}`} className="text-btn">
                    查看法规 <ArrowRight size={14} />
                  </Link>
                </section>
              ))}
            </div>
          )}
          {page === "reports" && <Reports records={regulations} />}
          {page === "ai-tools" && <AITools records={regulations} />}
          {["settings", "agencies"].includes(page) && (
            <SyncStatus logs={syncLogs} kind={databaseKind} />
          )}
          {page === "settings" && (
            <div className="settings-grid">
              <section className="panel">
                <h2>工作区设置</h2>
                <p>数据库与浏览器本地偏好</p>
                <div className="setting-row">
                  <span>
                    管理员访问<small>登录后可执行受保护的管理操作</small>
                  </span>
                  <Link href="/admin" className="button">
                    管理员登录
                  </Link>
                </div>
                <div className="setting-row">
                  <span>
                    数据模式<small>官方记录与开发示例逐条标识</small>
                  </span>
                  <span className="badge blue">官方来源与溯源</span>
                </div>
                <div className="setting-row">
                  <span>显示语言</span>
                  <span>简体中文 / English</span>
                </div>
                <div className="setting-row">
                  <span>统计日期（UTC）</span>
                  <span>{DEMO_DATE}</span>
                </div>
                <div className="setting-row">
                  <span>收藏法规</span>
                  <b>{saved.length}</b>
                </div>
                <div className="setting-row">
                  <span>关注规则</span>
                  <b>{watchlists.length}</b>
                </div>
              </section>
              <section className="panel">
                <h2>数据与通知连接</h2>
                <p>
                  已配置来源共用统一调度。云端运行记录请查看 GitHub
                  Actions；站内通知已接入，其他渠道未启用。
                </p>
                {[
                  "Browser Notification",
                  "Email / Webhook",
                  "企业微信 / 飞书 / 钉钉 / Slack",
                ].map((t) => (
                  <div className="setting-row" key={t}>
                    <span>{t}</span>
                    <span className="badge neutral">未接入</span>
                  </div>
                ))}
              </section>
            </div>
          )}
          <footer className="page-footer">
            <span>
              BioReg Radar <span>·</span> 全球生物药法规情报平台
            </span>
            <span>
              <ShieldCheck size={13} /> Official sources first <span>·</span>{" "}
              Weekly Digest / Watchlist / Notification
            </span>
          </footer>
        </main>
      </div>
      {ai && <AIExplainModal records={ai} onClose={() => setAi(null)} />}{" "}
      {toast && (
        <div className="toast" role="status">
          <Check size={17} />
          {toast}
          <button
            className="icon-btn"
            onClick={() => setToast("")}
            aria-label="关闭提示"
          >
            <X size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
