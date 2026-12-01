import { notifyChapterSaved } from '../realtime/rooms.js';
import { Router } from 'express';
import { authRequired } from '../auth.js';
import { db, saveDb, uuid, pushChapterSnapshot } from '../db.js';
import { canEdit } from '../access.js';
import { chapterRevision, readSelection } from '../writing/revisions.js';
import { buildWritingContext } from '../writing/context.js';
import { runWritingTool, consistencyCheck, callLLM, cleanWritingOutput } from '../ai.js';

function normPara(p) {
  return p.replace(/[\s，。！？、；：,.!?;:""''「」『』（）()—…·]/g, '').slice(0, 14);
}

// 基于 LCS 的段落级 diff，返回 [{type:'keep'|'insert'|'delete'|'replace', old?, new?}]
function diffParagraphs(oldText, newText) {
  const oldPs = String(oldText || '').split(/\n+/).map(s => s.trim()).filter(Boolean);
  const newPs = String(newText || '').split(/\n+/).map(s => s.trim()).filter(Boolean);
  const n = oldPs.length, m = newPs.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = normPara(oldPs[i]) === normPara(newPs[j]) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (normPara(oldPs[i]) === normPara(newPs[j])) {
      out.push({ type: 'keep', new: newPs[j] });
      i++; j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: 'delete', old: oldPs[i] });
      i++;
    } else {
      out.push({ type: 'insert', new: newPs[j] });
      j++;
    }
  }
  while (i < n) out.push({ type: 'delete', old: oldPs[i++] });
  while (j < m) out.push({ type: 'insert', new: newPs[j++] });
  // 相邻 delete+insert 合并为 replace
  const merged = [];
  for (let k = 0; k < out.length; k++) {
    if (out[k].type === 'delete' && out[k + 1]?.type === 'insert') {
      merged.push({ type: 'replace', old: out[k].old, new: out[k + 1].new });
      k++;
    } else {
      merged.push(out[k]);
    }
  }
  return merged;
}

const router = Router();
router.use(authRequired);

function ownChapter(req, id) {
  const d = db();
  const ch = d.chapters.find(c => c.id === id);
  if (!ch) return null;
  const proj = d.projects.find(p => p.id === ch.project_id);
  return proj && canEdit(req, proj) ? ch : null;
}

router.post('/rewrite', async (req, res) => {
  const { chapter_id, mode, target, instruction, content } = req.body || {};
  if (!mode || !['polish', 'expand', 'condense', 'continue', 'restyle'].includes(mode)) {
    return res.status(400).json({ code: 40001, message: '不支持的写作工具模式' });
  }
  if (req.body.selection) {
    const chapter = ownChapter(req, chapter_id);
    if (!chapter) return res.status(404).json({ code: 40401, message: '章节不存在' });
    const selected = readSelection(chapter.content || '', req.body.selection);
    if (!selected || selected.text !== req.body.selection.text) {
      return res.status(409).json({ code: 40901, message: '选段已变化，请重新选择正文' });
    }
    if (mode === 'continue') return res.status(400).json({ code: 40001, message: '请使用章节续写或选择选段改稿' });
    const revision = chapterRevision(chapter);
    const project = db().projects.find(p => p.id === chapter.project_id);
    const task = { polish: '轻度润色，保留作者的措辞习惯和原意', condense: '压缩冗余，保留核心信息与语气',
      expand: '补足具体细节，保持原意', restyle: '按作者指定方向改写表达' }[mode];
    const request = typeof instruction === 'string' ? instruction.trim().slice(0, 1000) : '';
    try {
      const context = buildWritingContext(db(), project, { chapter, focus: request, selection: selected });
      const raw = await callLLM([
        { role: 'system', content: '你是负责局部改稿的编辑。按作品语言，只输出能直接替换【当前选段】的正文。周围文字作为参考，不复述、不添加解释、标题标记或编辑注。任务：' + task },
        { role: 'user', content: context + '\n【作者本次要求】' + request },
      ], { max_tokens: 6500, temperature: 0.5, noFallback: true });
      const result = cleanWritingOutput(raw);
      if (!result || result.length > 12000) throw new Error('没有可用的改稿结果');
      return res.json({ code: 0, data: { result, revision } });
    } catch {
      return res.status(502).json({ code: 50201, message: '选段改稿暂时不可用，请重试' });
    }
  }
  let text = content || '';
  let sourceChapter = null;
  if (chapter_id) {
    const ch = ownChapter(req, chapter_id);
    if (!ch) return res.status(404).json({ code: 40401, message: '章节不存在' });
    sourceChapter = { content: ch.content, title: ch.title };
    if (target) {
      // 简单定位：按段落匹配
      const paras = (ch.content || '').split(/\n+/);
      const found = paras.find(p => p.includes(target.slice(0, 20)));
      text = found || ch.content;
    } else {
      text = ch.content;
    }
  }
  if (!text || !text.trim()) return res.status(400).json({ code: 40001, message: '没有可处理的文本' });
  try {
    const langProj = chapter_id ? db().projects.find(p => p.id === ownChapter(req, chapter_id)?.project_id) : null;
    const out = await runWritingTool(mode, text, instruction, langProj?.language);
    const diff = diffParagraphs(text, out.result || '');
    // 记录工具调用
    if (chapter_id) {
      const ch = ownChapter(req, chapter_id);
      if (ch) {
        const now = new Date().toISOString();
        db().messages.push({ id: uuid(), conversation_id: null, role: 'tool', content: JSON.stringify({ mode, chapter_id }), reply_type: 'other', tool_used: mode, created_at: now });
      }
    }
    saveDb();
    res.json({ code: 0, data: { ...out, diff, base_content: sourceChapter?.content, base_title: sourceChapter?.title } });
  } catch (e) {
    res.status(500).json({ code: 50001, message: e.message });
  }
});

// 一致性检查：人物 / 时间线 / 重复段落
router.post('/check', (req, res) => {
  const { chapter_id, content } = req.body || {};
  let text = content || '';
  if (chapter_id) {
    const ch = ownChapter(req, chapter_id);
    if (!ch) return res.status(404).json({ code: 40401, message: '章节不存在' });
    text = ch.content || '';
  }
  if (!text || !text.trim()) return res.status(400).json({ code: 40001, message: '没有可检查的文本' });
  const d = db();
  const proj = d.projects.find(p => p.id === (chapter_id ? ownChapter(req, chapter_id)?.project_id : null));
  const characters = proj ? d.character_cards.filter(c => c.project_id === proj.id) : [];
  const timeline = proj ? d.timeline_events.filter(t => t.project_id === proj.id) : [];
  res.json({ code: 0, data: { issues: consistencyCheck(text, characters, timeline) } });
});

router.post('/apply', (req, res) => {
  const { chapter_id, text, mode } = req.body || {};
  const ch = ownChapter(req, chapter_id);
  if (!ch) return res.status(404).json({ code: 40401, message: '章节不存在' });
  if ((req.body.base_content !== undefined && req.body.base_content !== ch.content)
    || (req.body.base_title !== undefined && req.body.base_title !== ch.title)) {
    return res.status(409).json({ code: 40901, message: '正文已在生成结果后修改，请重新生成，避免覆盖新内容' });
  }
  if (mode !== 'replace' && mode !== 'append' && mode !== 'selection') return res.status(400).json({ code: 40001, message: '请选择替换或追加' });
  const d = db();
  const orig = ch.content || '';
  const incoming = String(text || '').trim();
  if (!incoming) return res.status(400).json({ code: 40001, message: '没有可应用的文本' });

  // 判断工具结果是否已包含原文：取原文前两段做归一化包含检测
  const norm = (x) => x.replace(/[\s，。！？、；：,.!?;:""''「」『』（）()—…·]/g, '');
  const origPs = orig.split(/\n+/).map(s => s.trim()).filter(Boolean);
  const origKey = norm(origPs.slice(0, Math.min(2, origPs.length)).join(''));
  const containsOrig = origKey && norm(incoming).includes(origKey);

  let finalText;
  let applied = 'append';
  if (mode === 'selection') {
    const selected = readSelection(orig, req.body.selection, 12000);
    if (!selected || selected.text !== req.body.selection.text || req.body.revision !== chapterRevision(ch)) {
      return res.status(409).json({ code: 40901, message: '正文已变化，请重新选择或保留改稿后手动合并' });
    }
    if (typeof text !== 'string' || incoming.length > 12000) return res.status(400).json({ code: 40001, message: '改稿内容过长' });
    const replacement = text;
    finalText = orig.slice(0, selected.start) + replacement + orig.slice(selected.end);
    applied = 'selection';
  } else if (mode === 'replace') {
    // 用户明确确认整章替换（前端有删除确认）
    finalText = incoming;
    applied = 'replace';
  } else if (containsOrig) {
    // 结果已含原文（润色/扩写/续写完整全文）→ 直接使用
    finalText = incoming;
    applied = 'full';
  } else {
    // 结果只是新增片段（模型只输出了新增部分）→ 原文 + 新增，绝不丢原文
    finalText = (orig ? orig + '\n\n' : '') + incoming;
    applied = 'append';
  }

  pushChapterSnapshot(d, ch.id, ch.content, '写作工具应用前');
  ch.content = finalText;
  ch.word_count = finalText.length;
  ch.updated_at = new Date().toISOString();
  const proj = d.projects.find(p => p.id === ch.project_id);
  if (proj) proj.updated_at = ch.updated_at;
  saveDb();
  notifyChapterSaved(ch);
  res.json({ code: 0, data: { chapter: ch, applied, revision: chapterRevision(ch) } });
});

export default router;
