import Link from "next/link";
import type { officialComparisons } from "../server/changes/archive";
export type OfficialComparison = ReturnType<typeof officialComparisons>[number];
export function OfficialComparisonPanel({
  pairs,
  regulationId,
}: {
  pairs: OfficialComparison[];
  regulationId: string;
}) {
  if (!pairs.length)
    return (
      <p className="notice">
        尚无已核实的官方前后版本对比；系统记录变化不能单独证明法规要求发生修订。
      </p>
    );
  return (
    <section className="detail-history" id="official-comparison">
      <h2>官方版本对比</h2>
      <p>
        按官方文件原文比较。历史文件补存不计为今日变化；文字差异需结合产品及申报阶段评估。
      </p>
      {pairs.map((pair) => (
        <details key={pair.from + pair.to} className="detail-version">
          <summary>
            {pair.oldNumber} → {pair.newNumber} · {pair.sections.length}{" "}
            处文本差异
          </summary>
          <p>
            旧版发布：{pair.oldDate?.slice(0, 10) || "尚未核实"} · 新版发布：
            {pair.newDate?.slice(0, 10) || "尚未核实"}
          </p>
          <p>{pair.reason}</p>
          <blockquote>{pair.evidence}</blockquote>
          <div className="heading-actions">
            <a
              className="button"
              href={pair.oldUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              旧版官方 PDF ↗
            </a>
            <a
              className="button"
              href={pair.newUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              新版官方 PDF ↗
            </a>
            <Link
              className="button"
              href={
                "/ai-tools#" +
                new URLSearchParams({
                  kind: "comparison",
                  id: regulationId,
                  template: "compare",
                  from: pair.from,
                  to: pair.to,
                })
              }
            >
              AI 对比这两个版本
            </Link>
          </div>
          {pair.sections.map((s, i) => (
            <details key={i} className="comparison-text">
              <summary>
                {i + 1}.{" "}
                {
                  {
                    Added: "新增文字",
                    Removed: "删除文字",
                    Modified: "文字修改",
                  }[s.kind]
                }
              </summary>
              {s.old_value && (
                <div>
                  <strong>
                    旧版 · PDF 第 {s.old_pages?.join("、") || "待核对"} 页
                  </strong>
                  <p>{s.old_value}</p>
                </div>
              )}
              {s.new_value && (
                <div>
                  <strong>
                    新版 · PDF 第 {s.new_pages?.join("、") || "待核对"} 页
                  </strong>
                  <p>{s.new_value}</p>
                </div>
              )}
            </details>
          ))}
        </details>
      ))}
    </section>
  );
}
