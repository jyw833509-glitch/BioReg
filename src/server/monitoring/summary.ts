import {
  FOCUS_INTERVAL_HOURS,
  FOCUS_MAX_DAYS,
  isFocusDocument,
  monitorState,
} from "./policy";
export function monitoringSummary(
  sources: {
    code: string;
    enabled: boolean;
    last_status: string;
    last_sync_at: string | null;
    sync_frequency: number;
  }[],
  records: {
    id: string;
    regulator: string;
    title_original: string;
    source_metadata: unknown;
  }[],
  now = new Date(),
) {
  const focus = records.filter((r) =>
    isFocusDocument(r.regulator, r.title_original),
  );
  const items = focus.map((r) => {
    const s = monitorState(r.source_metadata),
      age = s?.last_success
        ? (+now - Date.parse(s.last_success)) / 3600000
        : Infinity;
    return {
      id: r.id,
      agency: r.regulator,
      title: r.title_original,
      lastSuccess: s?.last_success || null,
      reason: s?.reason || null,
      overdue: age > FOCUS_MAX_DAYS * 24,
      due: age > FOCUS_INTERVAL_HOURS,
      incomplete: s?.status !== "CHECKED",
    };
  });
  const staleSources = sources
    .filter(
      (s) =>
        s.enabled &&
        (!s.last_sync_at ||
          +now - Date.parse(s.last_sync_at) >
            Math.max(168, s.sync_frequency) * 3600000 + 6 * 3600000),
    )
    .map((s) => s.code);
  const incomplete = items.filter((r) => r.incomplete).length,
    overdue = items.filter((r) => r.overdue).length;
  return {
    label:
      staleSources.length || overdue
        ? "存在超期未核查"
        : sources.some((s) => s.enabled && s.last_status === "DEGRADED") ||
            incomplete
          ? "部分来源受限"
          : "按计划定期核查",
    asOf: now.toISOString(),
    focusTotal: focus.length,
    checked: items.filter((r) => !r.due).length,
    incomplete,
    overdue,
    staleSources,
    items,
  };
}
