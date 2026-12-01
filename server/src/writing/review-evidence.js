const REVIEW_BUDGET = 24000;
const MAX_CHAPTERS = 60;

function windows(content, limit) {
  if (content.length <= limit) return [{ text: content, offset: 0 }];
  const size = Math.floor(limit / 3);
  const middle = Math.floor((content.length - size) / 2);
  return [0, middle, content.length - size].map(offset => ({ text: content.slice(offset, offset + size), offset }));
}

export function reviewSources(chapters) {
  const available = chapters.filter(c => c.content?.trim());
  const count = Math.min(available.length, MAX_CHAPTERS);
  const sampled = count === available.length ? available : Array.from({ length: count }, (_, i) =>
    available[Math.round(i * (available.length - 1) / (count - 1))]);
  let remaining = REVIEW_BUDGET;
  const totalSampledChars = sampled.reduce((sum, chapter) => sum + chapter.content.length, 0);
  const share = Math.floor(REVIEW_BUDGET / Math.max(1, count));
  const reserved = sampled.reduce((sum, chapter) => sum + Math.min(share, chapter.content.length), 0);
  const oversize = sampled.filter(chapter => chapter.content.length > share).length;
  const perChapter = share + Math.floor((REVIEW_BUDGET - reserved) / Math.max(1, oversize));
  const samples = sampled.flatMap((chapter, index) => {
    const allowance = totalSampledChars <= REVIEW_BUDGET ? chapter.content.length : perChapter;
    const excerpts = windows(chapter.content, allowance);
    remaining -= excerpts.reduce((sum, excerpt) => sum + excerpt.text.length, 0);
    return excerpts.map((excerpt, i) => ({
      ref: 'R' + (index + 1) + '-' + (i + 1), chapter_id: chapter.id, chapter_title: chapter.title,
      chapter_number: Number(chapter.order_index || 0) + 1, ...excerpt,
    }));
  });
  const totalChars = available.reduce((sum, chapter) => sum + chapter.content.length, 0);
  const coverage = {
    total_chapters: available.length,
    covered_chapters: sampled.length,
    total_chars: totalChars,
    covered_chars: REVIEW_BUDGET - remaining,
  };
  return { samples, coverage };
}

export function groundFindings(raw, samples) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, 10)) {
    if (typeof item?.issue !== 'string' || typeof item?.suggestion !== 'string' ||
        !item.issue.trim() || !item.suggestion.trim()) continue;
    const evidence = [];
    for (const entry of Array.isArray(item.evidence) ? item.evidence.slice(0, 2) : []) {
      if (typeof entry?.quote !== 'string') continue;
      const quote = entry.quote.trim().slice(0, 180);
      const sample = samples.find(s => s.ref === entry.ref);
      if (!sample || quote.length < 8 || !sample.text.includes(quote)) continue;
      const { chapter_id, chapter_title, chapter_number } = sample;
      const offset = sample.offset + sample.text.indexOf(quote);
      if (!evidence.some(e => e.chapter_id === chapter_id && e.offset === offset)) {
        evidence.push({ chapter_id, chapter_title, chapter_number, quote, offset });
      }
    }
    if (!evidence.length) continue;
    if (['连续性', '重复'].includes(item.category) && evidence.length < 2) continue;
    out.push({ category: typeof item.category === 'string' ? item.category.slice(0, 16) : '表达',
      issue: item.issue.trim().slice(0, 250), suggestion: item.suggestion.trim().slice(0, 350), evidence });
  }
  return out;
}

export function repeatedPassages(chapters) {
  const seen = new Map();
  const out = [];
  for (const chapter of chapters) {
    for (const paragraph of (chapter.content || '').split(/\n+/)) {
      const quote = paragraph.trim();
      if (quote.length < 32) continue;
      const key = quote.replace(/\s+/g, '');
      const citation = { chapter_id: chapter.id, chapter_title: chapter.title,
        chapter_number: Number(chapter.order_index || 0) + 1, quote: quote.slice(0, 150) };
      const other = seen.get(key);
      if (!other) seen.set(key, citation);
      if (other && other.chapter_id !== chapter.id) {
        out.push({ category: '重复', issue: '这段文字出现在两个章节。',
          suggestion: '核对是否是刻意呼应。若两处用途相同，可保留一处，另一处用一句话指回。', evidence: [other, citation] });
        if (out.length >= 5) return out;
      }
    }
  }
  return out;
}
