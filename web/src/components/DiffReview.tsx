import { useState } from 'react';
import { api, type Chapter, type Message } from '../lib/api';
import { Button } from './ui';

export type AdoptionResult = {
  chapter: Chapter;
  adopted_segments: number[];
  adopted_chapter_id?: string;
  adopted_at?: string;
};

export default function DiffReview({ message, conversationId, chapter, chapters, beforeAdopt, onAdopted, onClose }: {
  message: Message; conversationId: string; chapter: Chapter | null; chapters: Chapter[];
  beforeAdopt: (id: string) => Promise<Chapter | undefined>;
  onAdopted: (result: AdoptionResult) => void; onClose: () => void;
}) {
  const binding = message.adopted_chapter_id || message.chapter_id;
  const [destination, setDestination] = useState(binding || chapter?.id || 'new');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [placement, setPlacement] = useState('replace');
  const segments = message.draft_segments || [];
  const saved = new Set(message.adopted_segments || []);
  const pending = segments.flatMap((_, i) => saved.has(i) ? [] : [i]);
  const [selected, setSelected] = useState(pending);
  const targetId = binding || destination;
  const target = chapters.find(c => c.id === targetId);
  const anchor = message.selection;
  const original = anchor && target ? target.content.slice(anchor.start, anchor.end) : '';

  async function adopt(indices: number[]) {
    if (busy || message.adopted_at || !indices.length) return;
    setBusy(true);
    setError('');
    try {
      const target = targetId === 'new' ? undefined : await beforeAdopt(targetId);
      if (targetId !== 'new' && !target) throw Error('目标章节已不存在');
      const result = await api.post<AdoptionResult>('/conversations/' + conversationId + '/adopt', {
        message_id: message.id,
        chapter_id: targetId === 'new' ? null : targetId,
        segment_indices: indices,
        base_content: target?.content,
        base_title: target?.title,
        placement,
      });
      onAdopted(result);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return <div className="rounded-xl border border-accent/30 bg-surface p-3">
    <div className="mb-2 flex items-center justify-between gap-2">
      <p className="text-xs font-semibold">采纳正文草稿</p>
      <Button variant="ghost" disabled={busy} onClick={onClose}>关闭</Button>
    </div>
    {binding ? <p className="mb-2 text-xs text-ink/60">目标章节 · {target?.title || '章节已不存在'}</p>
      : <select aria-label="目标章节" value={destination} disabled={busy} onChange={e => setDestination(e.target.value)}
          className="mb-2 w-full rounded-lg border border-ink/10 bg-paper px-2 py-1.5 text-xs">
        <option value="new">写入新章节</option>
        {chapters.map(c => <option key={c.id} value={c.id}>追加到 {c.title}</option>)}
      </select>}
    {anchor && <div className="mb-2 space-y-2">
      <blockquote className="max-h-24 overflow-y-auto whitespace-pre-wrap rounded-lg bg-paper p-2 text-xs">{original}</blockquote>
      <select aria-label="采纳位置" value={placement} disabled={busy} onChange={e => setPlacement(e.target.value)}
        className="w-full rounded-lg border border-ink/10 bg-paper px-2 py-1.5 text-xs">
        <option value="replace">替换原选段</option><option value="after">插入原选段后</option>
      </select>
    </div>}
    <div className="max-h-64 space-y-2 overflow-y-auto">
      {segments.map((segment, i) => <div key={i} className="rounded-lg bg-paper p-2 text-xs">
        <label className="flex items-start gap-2">
          <input type="checkbox" aria-label={'选择第 ' + (i + 1) + ' 段'} disabled={busy || saved.has(i)} checked={saved.has(i) || selected.includes(i)}
            onChange={e => setSelected(prev => e.target.checked ? [...prev, i] : prev.filter(j => j !== i))} />
          <span className="whitespace-pre-wrap">{segment}</span>
        </label>
        {saved.has(i) ? <span className="text-ink/55">已采纳</span> : !anchor &&
          <button disabled={busy} className="mt-1 text-accent" onClick={() => adopt([i])}>采纳此段</button>}
      </div>)}
    </div>
    {error && <p role="alert" className="mt-2 text-xs text-red-700">{error}</p>}
    {pending.length > 0 && <Button disabled={busy || !selected.some(i => !saved.has(i))} className="mt-2 w-full" onClick={() => adopt(selected)}>
      {busy ? '写入中…' : anchor ? '应用选中的正文' : '采纳选中段落'}
    </Button>}
  </div>;
}
