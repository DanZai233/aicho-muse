import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { reviewSources, groundFindings } from '../server/src/writing/review-evidence.js';

test('long review samples the middle and ending and validates exact evidence', () => {
  const middle = '这是需要检查的中间情节。';
  const ending = '这是必须被看见的最终场景。';
  const book = [{ id: 'long', title: '很长的章节', content: '甲'.repeat(20000) + middle + '乙'.repeat(20000) + ending }];
  const { samples, coverage } = reviewSources(book);
  assert.ok(coverage.covered_chars < coverage.total_chars);
  assert.ok(coverage.covered_chars <= 24000);
  assert.ok(samples[1].text.includes(middle));
  assert.ok(samples[2].text.endsWith(ending));
  const finding = { category: '连续性', issue: '有冲突', suggestion: '核对经过',
    evidence: [{ ref: samples[1].ref, quote: middle }, { ref: samples[2].ref, quote: ending }] };
  assert.equal(groundFindings([finding], samples)[0].evidence[1].offset, book[0].content.indexOf(ending));
  assert.deepEqual(groundFindings([{ ...finding, evidence: [finding.evidence[0], { ref: samples[2].ref, quote: '这句并非来自当前章节正文。' }] }], samples), []);
});

test('writing requests use the selected chapter, adopt exact draft segments and undo local rewrites', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'imuse-writing-tests-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  process.env.DATA_DIR = dir;
  delete process.env.MYSQL_HOST;
  delete process.env.DB_HOST;
  process.env.LLM_PROVIDER = 'deepseek';
  process.env.LLM_MODEL = 'deepseek-v4-flash';
  process.env.LLM_API_KEY = 'local-mock';
  const { default: express } = await import('../server/node_modules/express/index.js');
  const { initStorage, db } = await import('../server/src/db.js');
  const { signToken } = await import('../server/src/auth.js');
  await initStorage();
  const d = db();
  d.users.push({ id: 'writer' }, { id: 'reader' });
  d.projects.push({ id: 'book', title: '鼠鼠指南', genre: 'guide', user_id: 'writer',
    collaborators: [{ user_id: 'reader', role: 'viewer' }],
    writing_brief: { style: '轻松又务实' } }, { id: 'other', user_id: 'writer' });
  const selected = '选中的第二段，需要保留原有的语气。';
  const duplicate = '推门以后先把包放下来，给自己留出两分钟时间，然后再想今天要不要出门散步。';
  const current = { id: 'chapter8', title: '回家以后', project_id: 'book', order_index: 7,
    content: '前面保持原样。\n\n' + selected + '\n\n最后也保持原样。\n\n' + duplicate };
  d.chapters.push({ id: 'chapter1', title: '第一章', project_id: 'book', order_index: 0, content: '前文提到月亮公寓。\n\n' + duplicate },
    current, { id: 'elsewhere', project_id: 'other', content: '其他作品不应进入上下文' });
  d.outline_nodes.push({ id: 'o8', project_id: 'book', chapter_id: current.id, title: '回家以后', summary: '聚焦低精力休息', order_index: 7 });
  d.conversations.push({ id: 'chat', project_id: 'book', user_id: 'writer', title: '写作' },
    { id: 'read', project_id: 'book', user_id: 'reader', title: '只读' });
  const calls = [];
  const app = express();
  app.use(express.json());
  app.post('/chat/completions', (req, res) => {
    const prompt = req.body.messages[0].content;
    calls.push(req.body.messages);
    const content = prompt.includes('局部改稿') ? '缩短后，仍像我自己。'
      : prompt.includes('文评') ? JSON.stringify({ summary: '语气清楚', score: 83, paragraphs: ['建议给出具体做法。'],
          findings: [{ category: '表达', issue: '进一步具体化', suggestion: '增加例子',
            evidence: [{ ref: 'R1-1', quote: selected }] }] })
      : JSON.stringify({ tool: 'write_paragraph', params: { text: '可以采纳的第一段。\n\n你觉得怎么样？\n\n可以采纳的第二段。', kind: 'polish' } });
    res.json({ choices: [{ message: { content } }] });
  });
  app.use('/conversations', (await import('../server/src/routes/conversations.js')).default);
  app.use('/tools', (await import('../server/src/routes/tools.js')).default);
  app.use((await import('../server/src/routes/review.js')).default);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  process.env.LLM_BASE_URL = base;
  const request = (url, body, user = 'writer') => fetch(base + url, {
    method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + signToken({ id: user }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const range = { start: current.content.indexOf(selected), end: current.content.indexOf(selected) + selected.length, text: selected };
  const post = (body, id = 'chat', user = 'writer') => request('/conversations/' + id + '/messages', body, user);
  const adopt = (body, id = 'chat', user = 'writer') => request('/conversations/' + id + '/adopt', body, user);
  const stream = async message => {
    const response = await request('/conversations/chat/stream?message_id=' + message.id);
    assert.equal(response.status, 200);
    const payload = await response.text();
    return JSON.parse(payload.match(/event: text_done\ndata: ([^\n]+)/)[1]).message;
  };
  assert.equal((await post({ content: '请续写', chapter_id: 'elsewhere' })).status, 404);
  const turn = (await (await post({ content: '帮我润色这一段', chapter_id: current.id, selection: range })).json()).data.message;
  await post({ content: '续写第一章', chapter_id: 'chapter1' });
  const drafted = await stream(turn);
  assert.equal(drafted.chapter_id, current.id);
  assert.deepEqual(drafted.draft_segments, ['可以采纳的第一段。', '可以采纳的第二段。']);
  assert.match(calls[0][0].content, /当前正文 · 回家以后/);
  assert.match(calls[0][0].content, /轻松又务实/);
  assert.match(calls[0][0].content, /选中的第二段/);
  assert.doesNotMatch(calls[0][0].content, /其他作品不应进入上下文/);
  assert.equal((await stream(turn)).id, drafted.id);
  assert.equal(calls.length, 1);
  assert.equal((await adopt({ message_id: drafted.id, chapter_id: 'chapter1', segment_indices: [0] })).status, 409);
  assert.equal((await adopt({ message_id: drafted.id, chapter_id: current.id, segment_indices: [5] })).status, 400);
  const old = current.content;
  const rewrite = (await (await request('/tools/rewrite', { chapter_id: current.id, mode: 'condense', selection: range })).json()).data;
  const apply = body => request('/tools/apply', { chapter_id: current.id, mode: 'selection', ...body });
  const changed = (await (await apply({ revision: rewrite.revision, selection: range, text: rewrite.result })).json()).data;
  assert.equal(current.content, old.replace(selected, rewrite.result));
  assert.equal((await adopt({ message_id: drafted.id, chapter_id: current.id, segment_indices: [1] })).status, 409);
  assert.equal((await apply({ revision: rewrite.revision, selection: range, text: '过期修改' })).status, 409);
  const undo = await apply({ revision: changed.revision, selection: { start: range.start, end: range.start + rewrite.result.length, text: rewrite.result }, text: selected });
  assert.equal(undo.status, 200);
  assert.equal(current.content, old);

  const sectionReview = (await (await request('/projects/book/review', { chapter_id: current.id })).json()).data.review;
  assert.equal(sectionReview.findings[0].evidence[0].chapter_id, current.id);
  const fullReview = (await (await request('/projects/book/review', {})).json()).data.review;
  assert.equal(fullReview.findings[0].category, '重复');
  assert.equal(fullReview.findings[0].evidence.length, 2);

  const selectedAdoption = (await (await adopt({ message_id: drafted.id, chapter_id: current.id, segment_indices: [1] })).json()).data;
  assert.equal(current.content, old.replace(selected, drafted.draft_segments[1]));
  assert.ok(selectedAdoption.adopted_at);
  const unanchored = (await (await post({ content: '帮我续写第八章', chapter_id: current.id })).json()).data.message;
  const reply = await stream(unanchored);
  const first = (await (await adopt({ message_id: reply.id, chapter_id: current.id, segment_indices: [0] })).json()).data;
  assert.deepEqual(first.adopted_segments, [0]);
  assert.equal(first.adopted_at, undefined);
  const all = (await (await adopt({ message_id: reply.id, chapter_id: current.id, segment_indices: [0, 1] })).json()).data;
  assert.ok(all.adopted_at);
  assert.equal(current.content.split(reply.draft_segments[0]).length, 2);
  assert.doesNotMatch(current.content, /你觉得怎么样/);
  d.messages.push({ ...reply, id: 'reader-reply', conversation_id: 'read' });
  assert.equal((await adopt({ message_id: 'reader-reply', chapter_id: current.id, segment_indices: [0] }, 'read', 'reader')).status, 403);
});
