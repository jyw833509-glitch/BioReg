import { loadEnvConfig } from "@next/env";
import { mkdirSync, writeFileSync } from "node:fs";
import { directDb } from "../src/server/direct-db";
import {
  assessSnapshots,
  assessmentData,
} from "../src/server/changes/assessment";
import { CHANGE_POLICY } from "../src/server/changes/detect";
loadEnvConfig(process.cwd());
async function main() {
  const db = directDb();
  try {
    const counts: Record<string, number> = {};
    let corrected = 0,
      added = 0;
    const rows = await db.changeEvent.findMany({
      where: { regulation: { is_mock: false } },
      include: {
        previous_version: { select: { content_snapshot: true } },
        current_version: { select: { content_snapshot: true } },
        assessments: { where: { policy_version: CHANGE_POLICY } },
      },
      orderBy: { id: "asc" },
    });
    for (const event of rows) {
      const analysis = assessSnapshots(
        event.previous_version?.content_snapshot,
        event.current_version.content_snapshot,
      );
      counts[analysis.category!] = (counts[analysis.category!] || 0) + 1;
      if (
        analysis.severity !== event.severity ||
        JSON.stringify(analysis.change_types) !==
          JSON.stringify(event.change_types)
      )
        corrected++;
      if (!event.assessments.length) {
        await db.changeAssessment.create({
          data: assessmentData(event.id, analysis),
        });
        added++;
      }
    }
    const report = {
      at: new Date().toISOString(),
      policy: CHANGE_POLICY,
      examined: rows.length,
      appended: added,
      corrected,
      categories: counts,
      original_events_and_snapshots: "preserved",
    };
    mkdirSync(".data", { recursive: true });
    writeFileSync(
      ".data/change-reassessment.json",
      JSON.stringify(report, null, 2),
    );
    console.log(JSON.stringify(report));
  } finally {
    await db.$disconnect();
  }
}
main().catch(() => {
  console.error("CHANGE_REASSESSMENT_FAILED (credentials suppressed)");
  process.exitCode = 1;
});
