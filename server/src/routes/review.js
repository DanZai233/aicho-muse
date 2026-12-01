// 文评（Literary Review）：风格化作品评论 + 语音朗读
// 提供多档文评预设（温柔鼓励 / 老朋友 / 严厉导师 / 编辑审稿 / 读者来信 / 文学奖评审），
// 支持 LLM 生成与规则兜底，返回结构化的「评分 + 段落式评论 + 一句金句」供前端仪式感展示。
import { Router } from 'express';
import { authRequired } from '../auth.js';
import { db, saveDb, uuid } from '../db.js';
import { callLLM, personaPrompt } from '../ai.js';
import { findProject } from '../access.js';
import { bookChapters, buildWritingContext } from '../writing/context.js';
import { reviewSources, groundFindings, repeatedPassages } from '../writing/review-evidence.js';

const router = Router();
router.use(authRequired);

export const REVIEW_STYLES = [
  { id: 'gentle', name: '温柔鼓励', icon: '🌿', desc: '像一位懂你的朋友，先看见你的努力，再轻轻指出可以更好的地方。', persona: '你是位温柔而有洞察力的编辑，善于发现作品里闪光的细节，用温暖而不失专业的语气评论。' },
  { id: 'oldfriend', name: '老友夜谈', icon: '🍵', desc: '像多年老友深夜读稿，犀利里带着亲昵，说话不留情面但句句为你。', persona: '你是作者多年的老友，说话直率、亲切，会先调侃再认真谈作品。' },
  { id: 'strict', name: '严厉导师', icon: '🔥', desc: '高标准严要求，一针见血指出问题，毫不留情，适合想被逼一把的时候。', persona: '你是要求极高的写作导师，对作品不客气的批评，直接点出结构与文笔的硬伤，但批评是为了让作者变得更好。' },
  { id: 'editor', name: '编辑审稿', icon: '📝', desc: '从出版编辑视角给出专业审稿意见，结构、节奏、市场感面面俱到。', persona: '你是资深出版编辑，从市场与读者视角审稿，专业、冷静、条理清晰。' },
  { id: 'reader', name: '读者来信', icon: '💌', desc: '模拟一位真实读者的阅读感受，真诚、共情，像收到一封手写信。', persona: '你是一位刚读完这部作品的普通读者，真诚分享你的阅读感受与共鸣。' },
  { id: 'award', name: '文学奖评审', icon: '🏆', desc: '以文学奖评审的庄重口吻，从思想、语言、结构三个维度郑重评价。', persona: '你是严肃的文学奖终审评委，以庄重、凝练、有分量的语言评价作品。' },
];

function styleOf(id) {
  return REVIEW_STYLES.find(s => s.id === id) || REVIEW_STYLES[0];
}

// 文评落库：保存完整文评 + 评价人 + 音色信息（供「收下的文评」查看与重播）
function persistReview({ projectId, userId, style, persona, review, source }) {
  try {
    const d = db();
    const now = new Date().toISOString();
    const rec = {
      id: uuid(),
      project_id: projectId,
      user_id: userId,
      style_id: style?.id || '',
      style_name: style?.name || '',
      persona_id: persona?.id || null,
      persona_name: persona?.name || '',
      persona_avatar: persona?.avatar || '',
      persona_avatar_color: persona?.avatar_color || '#8b7d6b',
      voice_id: persona?.voice_id || null,
      voice_name: persona?.voice_name || '',
      score: review?.score ?? 70,
      summary: review?.summary || '',
      paragraphs: review?.paragraphs || [],
      quote: review?.quote || '',
      findings: review?.findings || [],
      coverage: review?.coverage,
      chapter_id: review?.chapter_id || null,
      source: source || 'llm',
      created_at: now,
    };
    d.reviews.push(rec);
    saveDb();
    return rec;
  } catch (e) {
    console.error('[Review] 落库失败:', e.message);
    return null;
  }
}


function buildReviewPrompt({ project, chapters, style, persona, samples, coverage, chapter }) {
  const title = project?.title || '未命名作品';
  const genre = project?.genre || '';
  const theme = project?.theme || '';
  const body = samples.map(s => `【${s.ref} · 第${s.chapter_number}章 ${s.chapter_title || ''}】\n${s.text}`).join('\n\n');
  const scope = chapter ? '单章精读' : '全书文评';
  const partial = coverage.covered_chars < coverage.total_chars;
  const wordCount = chapters.reduce((s, c) => s + (c.content || '').length, 0);
  const personaBlock = persona ? personaPrompt(persona) : '';
  return {
    system: `${personaBlock ? personaBlock + '\n\n' : ''}${style.persona}
你正在为一部作品写「文评」。请用中文输出，格式如下（严格 JSON，不要其他文字）：
{
  "score": 0-100 的整数评分,
  "summary": "一句话总评（不超过 30 字）",
  "paragraphs": ["评论正文，分成 3-5 个自然段，每段 40-120 字", "..."],
  "quote": "一句适合做结尾的金句（可用作品意象）",
  "findings": [{"category":"连续性、重复、结构、节奏、表达中的一项","issue":"问题","suggestion":"具体的修改建议","evidence":[{"ref":"R1-1","quote":"逐字摘录证据（8–180 字）"}]}]
}
要求：
1. 仅根据提供的正文给出具体评价。当前范围为 ${scope}，${partial ? '材料为取样，请避免宣称已读完全文' : '读稿材料覆盖当前范围全部正文'}。
2. 返回最多 5 条可执行改稿意见，每条至少引用一处原文。连续性冲突或重复必须给出前后两处不同证据。无可验证的问题可以不报。根据体裁检查：小说关注人设和时序，生活指南关注办法重复、适用条件、行动是否明确。切勿杜撰引文。
2. 段落之间要有层次：先总评感受，再谈优点（细节/语言/结构），再指出可提升处，最后收束。
3. 以选中「评者」的性格与说话风格为主，结合所选评论视角，保持角色语气鲜明，不要写成通用 AI 腔。
4. 若作品还很短（不足 200 字），请真诚鼓励开始，并给一两个具体的推进建议。`,
    user: `作品信息：
书名：《${title}》
体裁：${genre}
主题：${theme || '未设置'}
范围内字数：约 ${wordCount} 字
${buildWritingContext(db(), project, { chapter }).slice(0, 4500)}

正文：
${body || '（作品还没有正文）'}`,
  };
}

// POST /api/v1/projects/:id/review  body: { style?: string }
router.post('/projects/:id/review', async (req, res) => {
  const found = findProject(req, req.params.id);
  if (!found) return res.status(404).json({ code: 40401, message: '作品不存在' });
  const d = db();
  const allChapters = bookChapters(d, found.p.id);
  const chapter = req.body?.chapter_id ? allChapters.find(c => c.id === req.body.chapter_id) : null;
  if (req.body?.chapter_id && !chapter) return res.status(404).json({ code: 40401, message: '章节不存在' });
  const chapters = chapter ? [chapter] : allChapters;
  const { samples, coverage } = reviewSources(chapters);
  if (!samples.length) return res.status(400).json({ code: 40001, message: '写下正文后即可生成文评' });
  const repeated = chapter ? [] : repeatedPassages(chapters);
  const style = styleOf(req.body?.style);
  // 可选：用助手人设的性格来写文评（默认人设/预设/公开/自己的均可）
  let persona = null;
  if (req.body?.persona_id) {
    persona = d.personas.find(x => x.id === req.body.persona_id && (x.is_preset || x.is_public || x.user_id === req.user.id)) || null;
  }
  let personaInfo = persona ? { id: persona.id, name: persona.name, tagline: persona.tagline || '', avatar: persona.avatar || '', avatar_color: persona.avatar_color || '#8b7d6b', voice_profile_id: persona.voice_profile_id || null } : null;
  if (personaInfo?.voice_profile_id) {
    const vp = d.voices.find(v => v.id === personaInfo.voice_profile_id);
    if (vp?.voice_id) personaInfo = { ...personaInfo, voice_id: vp.voice_id, voice_name: vp.display_name || '' };
  }

  const { system, user } = buildReviewPrompt({ project: found.p, chapters, style, persona, samples, coverage, chapter });

  // 容错解析文评 JSON：即使 LLM 输出被截断/包裹多余文字，也尽量提取已生成的内容
  function parseReview(raw) {
    const text = String(raw || '');
    const block = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const rawJson = block ? block[1] : text;
    const m = rawJson.match(/\{[\s\S]*\}/);
    if (!m) return null;
    const candidate = m[0];
    let obj = null;
    try { obj = JSON.parse(candidate); }
    catch {
      // 被截断的 JSON：尝试补齐缺失的数组结尾/引号，尽量保留已生成内容
      try {
        let fixed = candidate
          .replace(/,\s*([}\]])\s*$/, '$1')
          .replace(/"quote"\s*:\s*"[^"]*$/s, '"quote": ""')
          .replace(/"paragraphs"\s*:\s*\[[\s\S]*?$/s, '"paragraphs": []');
        const closer = fixed.lastIndexOf('}');
        if (closer >= 0) fixed = fixed.slice(0, closer) + '}';
        obj = JSON.parse(fixed);
      } catch { /* 仍失败则走兜底 */ }
    }
    if (!obj || !(obj.summary || obj.paragraphs || obj.score != null)) return null;
    // 保留所有已生成的段落（截断时少丢内容）
    const paras = (Array.isArray(obj.paragraphs) ? obj.paragraphs : []).map(x => String(x).trim()).filter(Boolean).slice(0, 8);
    return {
      score: Math.max(0, Math.min(100, Number(obj.score) || 70)),
      summary: String(obj.summary || '').slice(0, 40),
      paragraphs: paras.length ? paras : [String(obj.paragraphs || obj.summary || text).trim()],
      quote: String(obj.quote || '').slice(0, 80),
      findings: groundFindings(obj.findings, samples),
      truncated: !!(!candidate.trimEnd().endsWith('}') || /"quote"\s*:\s*"[^"]*$/s.test(candidate)),
    };
  }

  try {
    let raw = await callLLM([
      { role: 'system', content: system },
      { role: 'user', content: user },
    ], { temperature: 0.75, max_tokens: 3500, noFallback: true });
    let review = parseReview(raw);

    // 截断补全：最多再请求 2 次，让模型续写剩余段落
    let rounds = 0;
    while (review && review.truncated && rounds < 2) {
      rounds++;
      const lastPara = review.paragraphs[review.paragraphs.length - 1] || '';
      const cont = await callLLM([
        { role: 'system', content: system },
        { role: 'user', content: user },
        { role: 'assistant', content: '已生成到：' + (review.summary ? review.summary + '。' : '') + '正文最后一段：「' + lastPara.slice(-80) + '」' },
        { role: 'user', content: '继续把文评写完，直接从刚才中断的地方接着写剩余段落，不要重复已写内容，输出严格 JSON（可包含全部字段）。' },
      ], { temperature: 0.75, max_tokens: 3500, noFallback: true }).catch(() => '');
      const more = parseReview(cont);
      if (more) {
        review.score = more.score || review.score;
        review.summary = more.summary || review.summary;
        // 追加新段落（去重）
        for (const para of more.paragraphs) {
          if (para && !review.paragraphs.includes(para)) review.paragraphs.push(para);
        }
        if (more.quote) review.quote = more.quote;
        review.findings.push(...more.findings);
        review.truncated = more.truncated;
        if (!more.truncated) break;
      } else break;
    }
    if (!review) throw new Error('文评格式不完整');
    review.findings = [...repeated, ...review.findings].slice(0, 8);
    review.coverage = coverage;
    review.chapter_id = chapter?.id || null;
    const rec = persistReview({ projectId: found.p.id, userId: req.user.id, style, persona: personaInfo, review, source: 'llm' });
    return res.json({ code: 0, data: { style, persona: personaInfo, review, saved: !!rec, review_id: rec?.id || null } });
  } catch (e) {
    console.error('[Review] 生成失败:', e.message);
    return res.status(502).json({ code: 50201, message: '文评暂时不可用，请稍后重试' });
  }
});

// 某本书的文评列表（自己可看，协作者可看）
router.get('/projects/:id/reviews', (req, res) => {
  const found = findProject(req, req.params.id);
  if (!found) return res.status(404).json({ code: 40401, message: '作品不存在' });
  const d = db();
  const list = d.reviews
    .filter(r => r.project_id === found.p.id)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  res.json({ code: 0, data: { list, total: list.length } });
});

// 我的全部文评
router.get('/reviews', (req, res) => {
  const d = db();
  const list = d.reviews
    .filter(r => r.user_id === req.user.id)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .map(r => {
      const p = d.projects.find(x => x.id === r.project_id);
      return { ...r, project_title: p?.title || '（已删除作品）' };
    });
  res.json({ code: 0, data: { list, total: list.length } });
});

// 删除一条文评
router.delete('/reviews/:id', (req, res) => {
  const d = db();
  const r = d.reviews.find(x => x.id === req.params.id && x.user_id === req.user.id);
  if (!r) return res.status(404).json({ code: 40401, message: '文评不存在' });
  d.reviews = d.reviews.filter(x => x.id !== r.id);
  saveDb();
  res.json({ code: 0, data: { ok: true } });
});

// GET /api/v1/review/styles 风格预设列表
router.get('/review/styles', (req, res) => {
  res.json({ code: 0, data: { styles: REVIEW_STYLES } });
});

export default router;
