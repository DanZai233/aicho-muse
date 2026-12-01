export type ReviewEvidence = {
  chapter_id: string; chapter_title: string; chapter_number: number; quote: string; offset?: number;
};
export type ReviewFinding = {
  category: string; issue: string; suggestion: string; evidence: ReviewEvidence[];
};
export type ReviewCoverage = {
  total_chapters: number; covered_chapters: number; total_chars: number; covered_chars: number;
};

export default function ReviewFindings({ findings, coverage, onLocate }: {
  findings?: ReviewFinding[]; coverage?: ReviewCoverage; onLocate?: (evidence: ReviewEvidence) => void;
}) {
  if (!findings?.length && !coverage) return null;
  return <div className="mt-3 space-y-2">
    {coverage && <p className="text-xs text-ink/60">
      {coverage.covered_chars < coverage.total_chars
        ? '本次按开头、中段与结尾取样，覆盖 ' + coverage.covered_chapters + '/' + coverage.total_chapters + ' 章'
        : '本次已覆盖所选范围的全部正文'}
    </p>}
    {!!findings?.length && <h3 className="text-sm font-semibold">可定位的改稿建议</h3>}
    {findings?.map((finding, i) => <article key={i} className="rounded-lg border border-ink/10 bg-paper/50 p-2.5 text-xs">
      <p className="font-medium">{finding.category} · {finding.issue}</p>
      <p className="mt-1 leading-5 text-ink/70">{finding.suggestion}</p>
      {finding.evidence.map((e, j) => <blockquote key={j} className="mt-2 border-l-2 border-accent/40 pl-2 leading-5">
        {onLocate ? <button onClick={() => onLocate(e)} className="text-left text-accent hover:underline">第 {e.chapter_number} 章 · {e.chapter_title} ↗</button>
          : <span>第 {e.chapter_number} 章 · {e.chapter_title}</span>}
        <p className="whitespace-pre-wrap break-words text-ink/65">{e.quote}</p>
      </blockquote>)}
    </article>)}
  </div>;
}
