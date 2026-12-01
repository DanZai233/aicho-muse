import { writingContext } from './genres.js';

const trim = (value, limit) => String(value || '').trim().slice(0, limit);

export function bookChapters(data, projectId) {
  return data.chapters.filter(c => c.project_id === projectId)
    .sort((a, b) => a.order_index - b.order_index);
}

function terms(value) {
  const normalized = String(value || '').toLowerCase();
  const words = normalized.match(/[a-z\d]{3,}/g) || [];
  for (const run of normalized.match(/[\p{Script=Han}]{2,}/gu) || []) {
    for (let i = 0; i < run.length - 1; i++) words.push(run.slice(i, i + 2));
  }
  return new Set(words.slice(0, 1000));
}

function relevance(value, query) {
  let score = 0;
  for (const term of terms(value)) if (query.has(term)) score++;
  return score;
}

function relevantExcerpt(content, query, size) {
  const blocks = String(content || '').split(/\n+/).flatMap(line => {
    const pieces = [];
    for (let i = 0; i < line.length; i += size) pieces.push(line.slice(i, i + size));
    return pieces;
  });
  return blocks.reduce((best, block) => (
    relevance(block, query) > relevance(best, query) ? block : best
  ), blocks.at(-1) || '');
}

export function buildWritingContext(data, project, { chapter, outlineNode, focus = '', selection } = {}) {
  const chapters = bookChapters(data, project.id);
  const outline = data.outline_nodes.filter(n => n.project_id === project.id)
    .sort((a, b) => a.order_index - b.order_index);
  const node = outlineNode || outline.find(n => n.chapter_id === chapter?.id);
  const chapterIndex = chapters.findIndex(c => c.id === chapter?.id);
  const outlineIndex = outline.indexOf(node);
  const siblingNodes = outlineIndex < 0 ? [] : outline.slice(Math.max(0, outlineIndex - 2), outlineIndex + 3);
  const prompt = terms([focus, chapter?.title, node?.title, node?.summary, selection?.text].filter(Boolean).join(' ').slice(0, 3000));
  const parts = [writingContext(project)];
  if (project.writing_brief) parts.push('【写作约定】\n' + trim(Object.values(project.writing_brief).filter(Boolean).join('\n'), 3000));
  if (node) parts.push('【本章大纲】' + node.title + '\n' + trim(node.summary, 3000));
  if (outline.length) {
    const directory = outline.slice(0, 100).map(n => n.title).join(' / ');
    parts.push('【目录】' + trim(directory, 1800));
    if (siblingNodes.length) parts.push('【附近章节】\n' + siblingNodes.filter(n => n !== node)
      .map(n => n.title + '：' + trim(n.summary, 250)).join('\n'));
  }
  if (chapter?.content) {
    const text = chapter.content;
    const start = selection ? Math.max(0, selection.start - 700) : 0;
    const current = selection ? text.slice(start, selection.end + 700)
      : text.length <= 3500 ? text : text.slice(0, 1000) + '\n…\n' + relevantExcerpt(text.slice(1000, -1900), prompt, 600) + '\n…\n' + text.slice(-1900);
    parts.push('【当前正文 · ' + chapter.title + '】\n' + current);
  }
  if (selection) parts.push('【当前选段】\n' + selection.text);
  const previous = chapterIndex > 0 ? chapters[chapterIndex - 1]
    : chapters.find(c => c.id === outline[outlineIndex - 1]?.chapter_id);
  if (previous?.content) parts.push('【前一章结尾 · ' + previous.title + '】\n' + previous.content.slice(-1500));
  const earlier = chapters.filter((c, i) => c.content && c.id !== previous?.id && c.id !== chapter?.id &&
    (chapterIndex >= 0 ? i < chapterIndex : outline.slice(0, Math.max(0, outlineIndex)).some(n => n.chapter_id === c.id)));
  const related = earlier.map(c => {
    const excerpt = relevantExcerpt(c.content, prompt, 650);
    return { c, excerpt, score: relevance(c.title + ' ' + excerpt, prompt) };
  }).filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 3);
  if (related.length) parts.push('【相关前文】\n' + related.map(({ c, excerpt }) => '《' + c.title + '》：' + excerpt).join('\n'));
  const cards = data.character_cards.filter(c => c.project_id === project.id);
  const events = data.timeline_events.filter(e => e.project_id === project.id);
  const ranked = (items, describe, max) => items.map(x => ({ text: describe(x), linked: x.linked_chapters?.includes(chapter?.id) }))
    .sort((a, b) => Number(!!b.linked) - Number(!!a.linked) || relevance(b.text, prompt) - relevance(a.text, prompt))
    .slice(0, max).map(x => x.text);
  if (cards.length) parts.push('【作品人物设定】\n' + ranked(cards, c => c.name + '（' + (c.role || '人物') + '）：' + trim(c.description, 240) + ' ' + trim(c.arc, 100), 10).join('\n'));
  if (events.length) parts.push('【已记录的时间线】\n' + ranked(events, e => trim([e.when, e.event, e.note].filter(Boolean).join(' '), 240), 8).join('\n'));
  return parts.join('\n\n');
}
