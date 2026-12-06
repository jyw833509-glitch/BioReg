import type { Prisma } from "../../generated/prisma/client";
import { CHANGE_POLICY, detectChange, type Detection } from "./detect";

export const assessmentInclude = {
  assessments: {
    where: { policy_version: CHANGE_POLICY },
    orderBy: { assessed_at: "desc" as const },
    take: 1,
  },
};
export function assessedSeverityWhere(
  severity: string,
): Prisma.ChangeEventWhereInput {
  return {
    OR: [
      {
        assessments: {
          some: {
            policy_version: CHANGE_POLICY,
            assessment: { path: ["severity"], equals: severity },
          },
        },
      },
      ...(severity === "LOW"
        ? [{ assessments: { none: { policy_version: CHANGE_POLICY } } }]
        : []),
    ],
  };
}
type Event = {
  severity: string;
  change_types: string[];
  change_summary: string;
  changed_fields: unknown;
  sections: unknown;
  assessments?: {
    assessment: unknown;
    policy_version: string;
    assessed_at?: Date;
  }[];
};
export function effectiveEvent<T extends Event>(event: T) {
  const saved = event.assessments?.[0];
  const assessment = saved?.assessment as Detection | undefined;
  // Unreviewed legacy evidence is never silently treated as a confirmed revision.
  const fallback: Detection = event.change_types.includes("NEW_DOCUMENT")
    ? {
        change_types: ["NEW_DOCUMENT"],
        severity: "LOW",
        changed_fields: [],
        sections: [],
        change_summary: "首次收录，不代表新发布或新修订。",
        category: "NEW_DOCUMENT",
        reason: "历史首次收录记录。",
      }
    : {
        change_types: ["CAPTURE_DIFFERENCE"],
        severity: "LOW",
        changed_fields: Array.isArray(event.changed_fields)
          ? event.changed_fields
          : [],
        sections: [],
        change_summary: "历史采集差异，尚待证据复核。",
        category: "CAPTURE_DIFFERENCE",
        reason: "尚未生成本次证据规则的复核记录。",
      };
  const next = assessment || fallback;
  return {
    ...event,
    ...next,
    assessment_policy: saved?.policy_version || "pending-review",
    assessment_reason: next.reason,
    original_detection: {
      severity: event.severity,
      change_types: event.change_types,
    },
    corrected:
      event.severity !== next.severity ||
      JSON.stringify(event.change_types) !== JSON.stringify(next.change_types),
  };
}
export function assessmentData(eventId: string, analysis: Detection) {
  return {
    event_id: eventId,
    policy_version: CHANGE_POLICY,
    category: analysis.category || "CAPTURE_DIFFERENCE",
    assessment: JSON.parse(JSON.stringify(analysis)) as Prisma.InputJsonObject,
  };
}
export function assessSnapshots(
  before: string | null | undefined,
  after: string,
) {
  try {
    return detectChange(before ? JSON.parse(before) : null, JSON.parse(after));
  } catch {
    return {
      category: "CAPTURE_DIFFERENCE",
      policy_version: CHANGE_POLICY,
      change_types: ["CAPTURE_DIFFERENCE"],
      severity: "LOW",
      changed_fields: [],
      sections: [],
      change_summary: "历史快照格式不足以完成复核。",
      reason: "历史证据无法结构化读取。",
    } as Detection;
  }
}
