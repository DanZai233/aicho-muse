import { notifyChapterSaved } from '../realtime/rooms.js';
import { Router } from 'express';
import { authRequired } from '../auth.js';
import { db, saveDb, uuid, pushChapterSnapshot } from '../db.js';
import { findProject, canView, canEdit } from '../access.js';
import { extractMemory } from '../ai.js';
import { chapterRevision, draftSegments, readSelection } from '../writing/revisions.js';
import { runWritingAgent } from '../agent/run.js';
import { checkQuota, consumeQuota } from '../quota.js';

const router = Router();
const generatingReplies = new Set();
router.use(authRequired);

function ownProject(req, id) {
  const f = findProject(req, id);
  return f ? f.p : null;
}
function ownConv(req, id) {
  const c = db().conversations.find(x => x.id === id);
  if (!c) return null;
  const proj = c.project_id ? db().projects.find(p => p.id === c.project_id) : null;
  if (c.user_id === req.user.id) return { c, role: 'owner' };
  if (proj && canEdit(req, proj)) return { c, role: 'editor' };
  return null;
}

function withJoins(c) {
  const d = db();
  const persona = c.persona_id ? d.personas.find(p => p.id === c.persona_id) : null;
  const voice = c.voice_profile_id ? d.voices.find(v => v.id === c.voice_profile_id) : null;
  const project = c.project_id ? d.projects.find(p => p.id === c.project_id) : null;
  // 朗读音色优先级：会话显式选择的音色 → 人设绑定的音色 → 站点默认音色
  let effectiveVoice = voice;
  if (!effectiveVoice && persona?.voice_profile_id) effectiveVoice = d.voices.find(v => v.id === persona.voice_profile_id) || null;
  if (!effectiveVoice && d.settings?.site?.default_voice_id) effectiveVoice = d.voices.find(v => v.id === d.settings.site.default_voice_id) || null;
  const last = d.messages.filter(m => m.conversation_id === c.id).sort((a, b) => a.created_at.localeCompare(b.created_at)).slice(-1)[0];
  return {
    ...c,
    linked_project_ids: c.linked_project_ids || [],
    persona: persona ? { id: persona.id, name: persona.name, tagline: persona.tagline, avatar: persona.avatar || null, avatar_color: persona.avatar_color } : null,
    voice: voice ? { id: voice.id, display_name: voice.display_name, provider: voice.provider, voice_id: voice.voice_id || null, params: voice.params } : null,
    effective_voice: effectiveVoice ? { id: effectiveVoice.id, display_name: effectiveVoice.display_name, provider: effectiveVoice.provider, voice_id: effectiveVoice.voice_id || null, params: effectiveVoice.params } : null,
    project: project ? { id: project.id, title: project.title, genre: project.genre } : null,
    last_message: last ? last.content.slice(0, 60) : null,
    updated_at: last ? last.created_at : c.created_at,
  };
}

router.get('/', (req, res) => {
  const d = db();
  const list = d.conversations.filter(c => c.user_id === req.user.id)
    .map(withJoins)
    .sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
  res.json({ code: 0, data: { list, total: list.length } });
});

router.post('/', (req, res) => {
  const d = db();
  const { project_id, persona_id, voice_profile_id } = req.body || {};
  if (project_id && !ownProject(req, project_id)) return res.status(404).json({ code: 40401, message: '作品不存在' });
  const persona = persona_id ? d.personas.find(p => p.id === persona_id && (p.is_preset || p.user_id === req.user.id)) : null;
  const voice = voice_profile_id ? d.voices.find(v => v.id === voice_profile_id && (v.is_preset || v.user_id === req.user.id)) : (persona?.voice_profile_id ? d.voices.find(v => v.id === persona.voice_profile_id && (v.is_preset || v.user_id === req.user.id)) : null);
  const now = new Date().toISOString();
  const c = {
    id: uuid(),
    user_id: req.user.id,
    project_id: project_id || null,
    persona_id: persona ? persona.id : (d.personas.find(p => p.is_preset && p.id === 'preset-liwen')?.id || null),
    persona_snapshot: persona ? JSON.parse(JSON.stringify(persona)) : null,
    voice_profile_id: voice ? voice.id : null,
    title: '新的创作会话',
    created_at: now,
    updated_at: now,
  };
  d.conversations.push(c);
  d.stats.conversations_created++;
  saveDb();
  res.json({ code: 0, data: { conversation: withJoins(c) } });
});

router.patch('/:id', (req, res) => {
  const d = db();
  const found = ownConv(req, req.params.id);
  if (!found) return res.status(404).json({ code: 40401, message: '会话不存在' });
  const c = found.c;
  if (req.body.title) c.title = req.body.title;
  if (req.body.persona_id !== undefined) {
    const np = req.body.persona_id ? d.personas.find(p => p.id === req.body.persona_id && (p.is_preset || p.user_id === req.user.id)) : null;
    if (req.body.persona_id && !np) return res.status(404).json({ code: 40401, message: '人设不存在' });
    c.persona_id = np ? np.id : null;
    c.persona_snapshot = np ? JSON.parse(JSON.stringify(np)) : null;
  }
  if (req.body.voice_profile_id !== undefined) c.voice_profile_id = req.body.voice_profile_id;
  // 记忆跨书接入：本会话临时允许引用其他作品（自己的书）的记忆
  if (Array.isArray(req.body.linked_project_ids)) {
    const ids = req.body.linked_project_ids.slice(0, 8);
    for (const pid of ids) {
      const pj = d.projects.find(x => x.id === pid);
      if (!pj || (pj.user_id !== req.user.id && !(pj.collaborators || []).some(c => c.user_id === req.user.id))) {
        return res.status(403).json({ code: 40301, message: '无权接入该作品的记忆库' });
      }
    }
    c.linked_project_ids = ids;
  }
  c.updated_at = new Date().toISOString();
  saveDb();
  res.json({ code: 0, data: { conversation: withJoins(c) } });
});

router.get('/:id', (req, res) => {
  const c = db().conversations.find(x => x.id === req.params.id && x.user_id === req.user.id);
  if (!c) return res.status(404).json({ code: 40401, message: '会话不存在' });
  res.json({ code: 0, data: { conversation: withJoins(c) } });
});

router.get('/:id/messages', (req, res) => {
  const d = db();
  const found = ownConv(req, req.params.id);
  if (!found) return res.status(404).json({ code: 40401, message: '会话不存在' });
  const c = found.c;
  const before = req.query.before || new Date().toISOString();
  const limit = Math.min(Number(req.query.limit) || 50, 200);
  let list = d.messages.filter(m => m.conversation_id === c.id && m.created_at < before)
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .slice(-limit);
  res.json({ code: 0, data: { list: list.map(message => ({ ...message, draft_segments: draftSegments(message) })), total: list.length } });
});

// 发送消息：返回 message 记录；SSE 通过 /stream 实时推送助手回复
router.post('/:id/messages', (req, res) => {
  const d = db();
  const found = ownConv(req, req.params.id);
  if (!found) return res.status(404).json({ code: 40401, message: '会话不存在' });
  const c = found.c;
  const { content, reply_as_voice, reference_doc_ids, chapter_id, selection } = req.body || {};
  const project = c.project_id ? ownProject(req, c.project_id) : null;
  if (c.project_id && !project) return res.status(404).json({ code: 40401, message: '作品不存在' });
  const chapter = chapter_id && project ? d.chapters.find(ch => ch.id === chapter_id && ch.project_id === project.id) : null;
  if (chapter_id && !chapter) return res.status(404).json({ code: 40401, message: '当前章节不存在' });
  let anchor;
  if (selection) {
    if (!chapter) return res.status(400).json({ code: 40001, message: '选段需要关联章节' });
    const selected = readSelection(chapter.content || '', selection);
    if (!selected || selected.text !== selection.text) return res.status(409).json({ code: 40901, message: '选段已变化，请重新选择正文' });
    anchor = { start: selected.start, end: selected.end, revision: chapterRevision(chapter) };
  }
  if (typeof content !== 'string' || !content.trim()) return res.status(400).json({ code: 40001, message: '消息不能为空' });
  // 校验 @ 参考文章属于当前作品且用户可访问
  const refIds = Array.isArray(reference_doc_ids) ? reference_doc_ids.slice(0, 8) : [];
  if (refIds.length) {
    if (!c.project_id) return res.status(400).json({ code: 40001, message: '该会话未关联作品，无法引用参考文章' });
    const proj = d.projects.find(p => p.id === c.project_id);
    if (!proj) return res.status(400).json({ code: 40001, message: '作品不存在' });
    for (const rid of refIds) {
      const doc = d.reference_docs.find(x => x.id === rid && x.project_id === c.project_id);
      if (!doc || !canView(req, proj)) return res.status(400).json({ code: 40001, message: '参考文章不存在或不可用' });
    }
  }
  const q = checkQuota('message', req.user.id);
  if (!q.allowed) return res.status(429).json({ code: 42901, message: '今日消息配额已用完（' + q.limit + ' 条），请明天再试', quota: q });
  const qm = checkQuota('message_minute', req.user.id);
  if (!qm.allowed) return res.status(429).json({ code: 42901, message: '发送太快了，请稍后再试（每分钟 ' + qm.limit + ' 条）', quota: qm });
  consumeQuota('message', req.user.id);
  consumeQuota('message_minute', req.user.id);
  const now = new Date().toISOString();
  const msg = { id: uuid(), conversation_id: c.id, role: 'user', content: content.trim(), reply_as_voice: !!reply_as_voice, reference_doc_ids: refIds, chapter_id: chapter?.id || null, selection: anchor, created_at: now };
  d.messages.push(msg);
  d.stats.messages_sent++;
  c.updated_at = now;
  if (!c.title || c.title === '新的创作会话') {
    const first = d.messages.find(m => m.conversation_id === c.id && m.role === 'user');
    c.title = first ? (first.content.slice(0, 20) + (first.content.length > 20 ? '…' : '')) : c.title;
  }
  const mem = extractMemory(content, c.project_id);
  mem.forEach(m => d.memories.push({ ...m, id: uuid(), user_id: req.user.id, created_at: now }));
  saveDb();
  res.status(202).json({ code: 0, data: { message: msg } });
});

// SSE 流式对话
router.get('/:id/stream', (req, res) => {
  const d = db();
  const found = ownConv(req, req.params.id);
  if (!found) return res.status(404).json({ code: 40401, message: '会话不存在' });
  const c = found.c;

  const project = c.project_id ? ownProject(req, c.project_id) : null;
  if (c.project_id && !project) return res.status(404).json({ code: 40401, message: '作品不存在' });
  const thread = d.messages.filter(m => m.conversation_id === c.id).sort((a, b) => a.created_at.localeCompare(b.created_at));
  const turn = req.query.message_id
    ? thread.find(m => m.id === req.query.message_id && m.role === 'user')
    : thread.findLast(m => m.role === 'user');
  if (!turn) return res.status(404).json({ code: 40401, message: '消息不存在' });
  const existing = thread.find(m => m.role === 'assistant' && m.response_to === turn.id);
  if (generatingReplies.has(turn.id)) return res.status(409).json({ code: 40901, message: '这条消息正在生成回复' });
  const chapter = turn.chapter_id && project
    ? d.chapters.find(ch => ch.id === turn.chapter_id && ch.project_id === project.id)
    : null;
  if (!existing && turn.chapter_id && !chapter) return res.status(404).json({ code: 40401, message: '发起时的章节已不存在' });
  const selection = turn.selection && chapter && chapterRevision(chapter) === turn.selection.revision
    ? readSelection(chapter.content || '', turn.selection)
    : null;
  if (!existing && turn.selection && !selection) return res.status(409).json({ code: 40901, message: '选段所在章节已修改，请重新发起' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  if (existing) {
    send('text_delta', { delta: existing.content });
    send('text_done', { message_id: existing.id, reply_type: existing.reply_type, source: existing.source, message: { ...existing, draft_segments: draftSegments(existing) } });
    send('done', {});
    return res.end();
  }
  generatingReplies.add(turn.id);
  const persona = c.persona_snapshot || d.personas.find(p => p.id === c.persona_id) || null;
  const voice = d.voices.find(v => v.id === c.voice_profile_id) || null;
  const history = thread.slice(Math.max(0, thread.indexOf(turn) - 12), thread.indexOf(turn))
    .map(m => ({ role: m.role, content: m.content }));

  // 记忆跨书接入：读取本会话临时接入的其他作品
  const linkedProjectIds = (c.linked_project_ids || []).filter(pid => {
    const pj = d.projects.find(x => x.id === pid);
    return pj && (pj.user_id === req.user.id || (pj.collaborators || []).some(x => x.user_id === req.user.id));
  });

  const input = turn.content;

  // 加载用户 @ 的参考文章分块（大文本按需取，限制总注入量防超长）
  let referenceDocs = [];
  try {
    const refIds = turn.reference_doc_ids || [];
    if (refIds.length) {
      const docs = d.reference_docs.filter(x => refIds.includes(x.id) && x.project_id === c.project_id);
      for (const doc of docs) {
        const chunks = d.reference_chunks.filter(c => c.doc_id === doc.id).sort((a, b) => a.idx - b.idx);
        let excerpts = [];
        let total = 0;
        for (const ch of chunks) {
          if (total >= 8000) break;
          excerpts.push(ch.text.slice(0, 2000));
          total += ch.text.length;
        }
        referenceDocs.push({ id: doc.id, title: doc.title, excerpts });
      }
    }
  } catch (e) { console.error('[SSE] 参考文章加载失败:', e.message); }

  (async () => {
    try {
      send('start', { ok: true });
      const { reply, replyType, source, tool, params } = await runWritingAgent({
        persona, project, chapter, selection, input, history, wantVoice: turn.reply_as_voice, userId: req.user.id, conversationId: c.id, referenceDocs, linkedProjectIds,
      });
      // 流式输出：按句分片
      const chunks = reply.split(/(?<=[。！？!?；;])/).filter(s => s.trim());
      for (const piece of chunks) send('text_delta', { delta: piece });
      const now = new Date().toISOString();
      const assistantMsg = { id: uuid(), conversation_id: c.id, role: 'assistant', response_to: turn.id, content: reply.trim(), reply_type: replyType, source, tool: tool || null, params: params || null, chapter_id: chapter?.id || null, selection: turn.selection, created_at: now };
      d.messages.push(assistantMsg);
      d.stats.messages_sent++;
      c.updated_at = now;
      saveDb();
      send('text_done', { message_id: assistantMsg.id, reply_type: replyType, source, tool: tool || null, params: params || null, message: { ...assistantMsg, draft_segments: draftSegments(assistantMsg) } });
      if (turn.reply_as_voice) {
        send('audio_ready', { audio_url: null, note: '使用浏览器 TTS 播放', voice: voice ? { display_name: voice.display_name, params: voice.params } : null, text: reply.trim() });
      }
      send('done', {});
      res.end();
    } catch (e) {
      console.error('[SSE]', e);
      send('error', { message: e.message || '生成失败' });
      res.end();
    } finally {
      generatingReplies.delete(turn.id);
    }
  })();

  req.on('close', () => {
    res.end();
  });
});

// 采纳助手回复到文章：追加到指定章节，或新建章节
router.post('/:id/adopt', (req, res) => {
  const d = db();
  const found = ownConv(req, req.params.id);
  if (!found) return res.status(404).json({ code: 40401, message: '会话不存在' });
  const c = found.c;
  const { message_id, chapter_id, mode, text } = req.body || {};
  const msg = d.messages.find(m => m.id === message_id && m.conversation_id === c.id);
  if (!msg || msg.role !== 'assistant') return res.status(400).json({ code: 40001, message: '消息不存在或不是助手回复' });
  const project = c.project_id ? ownProject(req, c.project_id) : null;
  if (!project || !canEdit(req, project)) return res.status(403).json({ code: 40301, message: '没有作品编辑权限' });
  const segments = draftSegments(msg);
  if (!segments.length) return res.status(400).json({ code: 40003, message: '这条回复没有可采纳的正文' });
  const requested = req.body.segment_indices ?? (mode === 'segment'
    ? [segments.indexOf(String(text || '').trim())]
    : segments.map((_, index) => index));
  if (!Array.isArray(requested) || !requested.length ||
      requested.some(i => !Number.isInteger(i) || i < 0 || i >= segments.length)) {
    return res.status(400).json({ code: 40001, message: '请选择预览中的正文段落' });
  }

  const saved = Array.isArray(msg.adopted_segments) ? msg.adopted_segments : [];
  const remaining = [...new Set(requested)].filter(i => !saved.includes(i)).sort((a, b) => a - b);
  const targetId = msg.adopted_chapter_id || msg.chapter_id || chapter_id;
  let target = targetId ? d.chapters.find(ch => ch.id === targetId && ch.project_id === project.id) : null;
  if (targetId && !target) return res.status(404).json({ code: 40401, message: '目标章节不存在' });
  const result = () => res.json({ code: 0, data: {
    chapter: target, adopted: !!msg.adopted_at, adopted_at: msg.adopted_at,
    adopted_segments: msg.adopted_segments || [], adopted_chapter_id: msg.adopted_chapter_id,
  } });
  if (msg.adopted_at || !remaining.length) return result();
  if (chapter_id && targetId !== chapter_id) return res.status(409).json({ code: 40901, message: '这条建议已绑定发起时的章节' });
  const adoptText = remaining.map(i => segments[i]).join('\n\n');
  const now = new Date().toISOString();
  if (target) {
    const content = target.content || '';
    const anchor = msg.selection;
    const selected = anchor && chapterRevision(target) === anchor.revision ? readSelection(content, anchor) : null;
    if (anchor && !selected) return res.status(409).json({ code: 40901, message: '原选段已变化，请重新生成' });
    if ((req.body.base_content !== undefined && req.body.base_content !== content)
      || (req.body.base_title !== undefined && req.body.base_title !== target.title)) {
      return res.status(409).json({ code: 40901, message: '目标章节已更新，请核对正文后再采纳' });
    }
    pushChapterSnapshot(d, target.id, content, '采纳对话内容前');
    if (selected) {
      target.content = req.body.placement === 'after'
        ? content.slice(0, selected.end) + '\n\n' + adoptText + content.slice(selected.end)
        : content.slice(0, selected.start) + adoptText + content.slice(selected.end);
    } else {
      target.content = (content ? content + '\n\n' : '') + adoptText;
    }
    target.word_count = target.content.length;
    target.updated_at = now;
  } else {
    const maxOrder = d.chapters.filter(ch => ch.project_id === project.id).reduce((m, ch) => Math.max(m, ch.order_index), -1);
    target = { id: uuid(), project_id: project.id, title: '新章节（来自对话）', content: adoptText,
      order_index: maxOrder + 1, status: 'draft', word_count: adoptText.length, created_at: now, updated_at: now };
    d.chapters.push(target);
  }
  project.updated_at = now;
  msg.adopted_chapter_id = target.id;
  msg.adopted_segments = [...saved, ...remaining];
  if (msg.selection || msg.adopted_segments.length === segments.length) msg.adopted_at = now;
  saveDb();
  notifyChapterSaved(target);
  return result();
});

router.delete('/:id', (req, res) => {
  const d = db();
  const found = ownConv(req, req.params.id);
  if (!found) return res.status(404).json({ code: 40401, message: '会话不存在' });
  const c = found.c;
  d.conversations = d.conversations.filter(x => x.id !== c.id);
  d.messages = d.messages.filter(m => m.conversation_id !== c.id);
  saveDb();
  res.json({ code: 0, data: { ok: true } });
});

export default router;
