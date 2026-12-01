import { Router } from 'express';
import { authRequired } from '../auth.js';
import { db, saveDb, uuid, pushChapterSnapshot } from '../db.js';
import { canView, canEdit } from '../access.js';
import { callLLM } from '../ai.js';
import { writingContext, EDITOR_RULES } from '../writing/genres.js';
import { bookChapters, buildWritingContext } from '../writing/context.js';
import { chapterRevision } from '../writing/revisions.js';
import { notifyChapterSaved } from '../realtime/rooms.js';

const text = (value, max = 12000) => typeof value === 'string' ? value.trim().slice(0, max) : '';
export function parseOutlinePlan(raw) {
  const match = String(raw).match(/\[[\s\S]*\]/);
  if (!match) throw new Error('大纲格式不完整，请重新生成；已有内容未修改');
  const list = JSON.parse(match[0]);
  if (!Array.isArray(list) || !list.length || list.length > 24) throw new Error('请生成 1–24 章大纲');
  return list.map(n => {
    const title = text(n?.title, 160), summary = text(n?.summary);
    if (!title || !summary) throw new Error('大纲缺少标题或详细写作说明，请重新生成');
    return { title, summary };
  });
}

export function createPlanningRouter(generate = callLLM) {
  const router = Router();
  router.use(authRequired);
  function project(req, res, id) {
    const p = db().projects.find(x => x.id === id);
    if (!p || !canView(req, p)) { res.status(404).json({ code: 40401, message: '作品不存在' }); return null; }
    if (!canEdit(req, p)) { res.status(403).json({ code: 40301, message: '没有编辑权限' }); return null; }
    return p;
  }
  function node(req, res) {
    const n = db().outline_nodes.find(x => x.id === req.params.id);
    if (!n) { res.status(404).json({ code: 40401, message: '大纲节点不存在，请刷新列表' }); return null; }
    const p = project(req, res, n.project_id);
    return p ? { n, p } : null;
  }
  router.post('/projects/:pid/outline-plan', async (req, res) => {
    const p = project(req, res, req.params.pid); if (!p) return;
    const b = req.body || {};
    const brief = { purpose: text(b.purpose, 3000), audience: text(b.audience, 1000), style: text(b.style, 1500), coverage: text(b.coverage, 4000), constraints: text(b.constraints, 2000) };
    if (!brief.purpose || !brief.audience || !brief.style) return res.status(400).json({ code: 40001, message: '先告诉我写作目标、读者和想要的口吻，再生成大纲' });
    const count = Math.max(3, Math.min(20, Number(b.chapter_count) || 10));
    const existing = db().outline_nodes.filter(x => x.project_id === p.id).slice(0, 24).map(x => ({ title: x.title, summary: x.summary }));
    try {
      const result = await generate([
        { role: 'system', content: EDITOR_RULES + '\n你是图书策划编辑。根据已确认的写作意图设计一份可以直接指导正文写作的详细大纲。只输出 JSON 数组 [{"title":"章节标题","summary":"详细说明，使用换行分段"}]。每章 summary 约 180–350 字，包含本章目标、3–5 个小节和展开要点、具体场景/例子、可执行清单或读者收获、与下章衔接。非虚构不虚构事实或来源；故事类则写场景、人物动机与情节推进。生活指南每章加低精力/低预算备选方案。遵循用户的语言、口吻、覆盖范围和禁区。' },
        { role: 'user', content: writingContext(p) + '\n已确认的写作意图：' + JSON.stringify(brief) + '\n请规划 ' + count + ' 章。现有大纲仅供参考，不自动覆盖：' + JSON.stringify(existing) },
      ], { max_tokens: 12000, temperature: 0.7 });
      const nodes = parseOutlinePlan(result);
      res.json({ code: 0, data: { nodes, plan_id: uuid(), brief } });
    } catch (e) { res.status(502).json({ code: 50201, message: e.message || '生成失败，请重试' }); }
  });
  router.post('/projects/:pid/outline-plan/adopt', (req, res) => {
    const p = project(req, res, req.params.pid); if (!p) return;
    const planId = text(req.body?.plan_id, 100);
    if (!planId) return res.status(400).json({ code: 40001, message: '缺少大纲草稿标识，请重新生成' });
    try {
      const nodes = parseOutlinePlan(JSON.stringify(req.body.nodes));
      const d = db(), old = d.outline_nodes.filter(x => x.project_id === p.id);
      const adopted = old.filter(x => x.source_plan_id === planId);
      if (adopted.length) return res.json({ code: 0, data: { nodes: adopted, duplicate: true } });
      let order = Math.max(-1, ...old.map(x => x.order_index || 0));
      const now = new Date().toISOString();
      const created = nodes.map(n => ({ ...n, id: uuid(), project_id: p.id, chapter_id: null, parent_id: null, order_index: ++order, source_plan_id: planId, created_at: now, updated_at: now }));
      d.outline_nodes.push(...created);
      p.writing_brief = { purpose: text(req.body.brief?.purpose, 3000), audience: text(req.body.brief?.audience, 1000), style: text(req.body.brief?.style, 1500), coverage: text(req.body.brief?.coverage, 4000), constraints: text(req.body.brief?.constraints, 2000) };
      p.updated_at = now; saveDb();
      res.json({ code: 0, data: { nodes: created } });
    } catch (e) { res.status(400).json({ code: 40001, message: e.message }); }
  });
  function linkedChapter(n, p) {
    return db().chapters.find(c => c.id === n.chapter_id && c.project_id === p.id);
  }

  router.post('/outline/:id/draft', async (req, res) => {
    const found = node(req, res); if (!found) return;
    const { n, p } = found;
    const chapter = linkedChapter(n, p);
    const source = { title: n.title, summary: n.summary, chapter_id: chapter?.id || null, revision: chapter ? chapterRevision(chapter) : null };
    const instructions = text(req.body?.instructions, 3000);
    const section = text(req.body?.section, 300);
    const mode = section ? 'section' : 'chapter';
    const words = Math.max(300, Math.min(4000, Number(req.body?.word_count) || 1200));
    const task = section
      ? '只写要添加到当前章末的小节。使用指定小节标题，补充新内容，避免复述已有正文。'
      : '按本章大纲写一份完整的本章正文草稿。不要写后续章节。';
    try {
      const result = await generate([
        { role: 'system', content: EDITOR_RULES + '\n你是文学与非虚构写作助手。' + task +
          ' 按作品语言和写作约定写真实可用的正文，保持连贯。只输出正文，可使用小标题、清单和例子。叙事作品写具体场景，避免把大纲扩成提要。' },
        { role: 'user', content: buildWritingContext(db(), p, { chapter, outlineNode: n, focus: section + ' ' + instructions }) +
          '\n目标约 ' + words + ' 字。' + (section ? '\n指定小节：' + section : '') + '\n额外要求：' + instructions },
      ], { max_tokens: Math.min(12000, words * 3), temperature: 0.75, noFallback: true });
      if (!text(result, 50000)) throw new Error('AI 未返回正文，请重试');
      res.json({ code: 0, data: { content: text(result, 50000), source, draft_id: uuid(), mode, section } });
    } catch (e) { res.status(502).json({ code: 50201, message: e.message || '正文生成失败' }); }
  });

  router.post('/outline/:id/draft/adopt', (req, res) => {
    const found = node(req, res); if (!found) return;
    const { n, p } = found, b = req.body || {}, d = db();
    const draftId = text(b.draft_id, 100), content = text(b.content, 50000);
    const operation = b.operation || 'save';
    if (!draftId || !content || !['save', 'candidate', 'append', 'replace'].includes(operation)) {
      return res.status(400).json({ code: 40001, message: '请提供正文草稿和有效的保存方式' });
    }
    let chapter = linkedChapter(n, p);
    const previous = d.chapters.find(c => c.project_id === p.id &&
      (c.id === chapter?.id || c.source_outline_id === n.id) &&
      (c.source_draft_id === draftId || c.adopted_drafts?.includes(draftId)));
    const candidate = chapter && d.snapshots.find(s => s.chapter_id === chapter.id && s.source_draft_id === draftId);
    if (previous || candidate) return res.json({ code: 0, data: { chapter: previous || chapter, duplicate: true, candidate: !!candidate } });
    if (b.source?.title !== n.title || b.source?.summary !== n.summary ||
        (b.source?.chapter_id ?? null) !== (chapter?.id || null) ||
        (b.source?.revision ?? null) !== (chapter ? chapterRevision(chapter) : null)) {
      return res.status(409).json({ code: 40901, message: '大纲或关联正文已变化，请核对后重新生成。预览仍可复制。' });
    }
    if ((!chapter && operation !== 'save') || (chapter?.content && operation === 'save') ||
        (operation === 'append' && b.mode !== 'section')) {
      return res.status(400).json({ code: 40001, message: '请为当前草稿选择适用的保存方式' });
    }
    const now = new Date().toISOString();
    const section = text(b.section, 300);
    const fullContent = b.mode === 'section' && chapter?.content
      ? chapter.content + '\n\n' + content
      : content;
    if (operation === 'candidate') {
      pushChapterSnapshot(d, chapter.id, fullContent, section ? '候选小节 · ' + section : '候选正文', draftId);
      saveDb();
      return res.json({ code: 0, data: { chapter, candidate: true } });
    }
    if (chapter) {
      pushChapterSnapshot(d, chapter.id, chapter.content || '', section ? '补写小节前' : '应用大纲草稿前');
      chapter.content = fullContent;
      chapter.word_count = fullContent.length;
      chapter.updated_at = now;
    } else {
      const chapters = bookChapters(d, p.id);
      const outline = d.outline_nodes.filter(x => x.project_id === p.id).sort((a, b) => a.order_index - b.order_index);
      const pos = outline.indexOf(n);
      const next = outline.slice(pos + 1).find(x => chapters.some(c => c.id === x.chapter_id));
      const insertAt = next ? chapters.findIndex(c => c.id === next.chapter_id) : chapters.length;
      chapter = { id: uuid(), project_id: p.id, title: n.title, content, word_count: content.length,
        order_index: insertAt, status: 'draft', source_draft_id: draftId, created_at: now, updated_at: now };
      chapters.splice(insertAt, 0, chapter);
      chapters.forEach((c, i) => { c.order_index = i; });
      d.chapters.push(chapter);
      n.chapter_id = chapter.id;
    }
    // An existing manually associated chapter can be linked by more than one node.
    chapter.adopted_drafts = [...(chapter.adopted_drafts || []), draftId].slice(-100);
    chapter.source_outline_id ||= n.id;
    n.updated_at = now;
    p.updated_at = now;
    saveDb();
    notifyChapterSaved(chapter);
    res.json({ code: 0, data: { chapter, candidate: false } });
  });
  return router;
}
export default createPlanningRouter();
