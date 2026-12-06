export const FOCUS_POLICY = "ema-fda-biologics-cmc-v1";
export const FOCUS_INTERVAL_HOURS = 24;
export const FOCUS_RETRY_HOURS = 6;
export const FOCUS_MAX_DAYS = 3;
export function isFocusDocument(code: string, title: string) {
  return (
    ["EMA", "FDA"].includes(code) &&
    /antibod|biosimilar|similar biological|therapeutic protein|biotechnolog|ICH Q5|ICH Q6B/i.test(
      title,
    ) &&
    /quality|CMC|manufactur|analyt|comparab|characteri|specification|stability|viral|Q5|Q6B/i.test(
      title,
    )
  );
}
export interface Monitor {
  policy: string;
  last_attempt: string;
  last_success: string | null;
  status: string;
  reason: string | null;
  next_attempt: string;
}
export function monitorState(metadata: unknown): Monitor | null {
  return (
    metadata && typeof metadata === "object"
      ? (metadata as Record<string, unknown>).bioreg_monitor
      : null
  ) as Monitor | null;
}
export function nextMonitor(
  previous: Monitor | null,
  success: boolean,
  reason: string | null,
  now = new Date(),
): Monitor {
  return {
    policy: FOCUS_POLICY,
    last_attempt: now.toISOString(),
    last_success: success ? now.toISOString() : previous?.last_success || null,
    status: success ? "CHECKED" : "INCOMPLETE",
    reason,
    next_attempt: new Date(
      now.getTime() +
        (success ? FOCUS_INTERVAL_HOURS : FOCUS_RETRY_HOURS) * 3600000,
    ).toISOString(),
  };
}
export function focusDue(metadata: unknown, now = new Date()) {
  const state = monitorState(metadata);
  return (
    !state ||
    !Number.isFinite(Date.parse(state.next_attempt)) ||
    Date.parse(state.next_attempt) <= now.getTime()
  );
}
