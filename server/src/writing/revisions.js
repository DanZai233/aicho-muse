import { createHash } from 'node:crypto';

export function chapterRevision(chapter) {
  return createHash('sha256')
    .update(JSON.stringify([chapter.id, chapter.title, chapter.content || '']))
    .digest('hex');
}

export function readSelection(content, selection, maxLength = 6000) {
  const { start, end } = selection || {};
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 ||
      end <= start || end > content.length || end - start > maxLength) return null;
  const text = content.slice(start, end);
  return text.trim() ? { start, end, text } : null;
}

// Keep narrative questions and quoted dialogue. Exclude assistant-only lines
// using the same list that the server exposes for preview and accepts for adoption.
export function draftSegments(message) {
  if (message.reply_type !== 'writing' || message.source === 'rules') return [];
  const segments = String(message.content || '').split(/\n{2,}/)
    .map(paragraph => paragraph.split('\n')
      .filter(line => !/^\s*(?:(?:[—–-]+\s*)?编辑注[：:]|(?:以下是|这是)(?:改写|润色|续写|正文|修改)|(?:你觉得|你怎么看|你想要我|要不要我|如果你愿意，我可以).*[？?。！!]?$)/u.test(line))
      .join('\n').trim())
    .filter(Boolean);
  return [...new Set(segments)];
}
