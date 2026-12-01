import { useRef, useState } from 'react';
import { api, type Chapter } from '../lib/api';
import { Button, Input } from './ui';

export type TextSelection = { start: number; end: number; text: string };
type RevisionMode = 'polish' | 'condense' | 'expand' | 'restyle';
const actions: { id: RevisionMode; label: string }[] = [
  { id: 'polish', label: '轻度润色' }, { id: 'condense', label: '压短一点' },
  { id: 'expand', label: '补充细节' }, { id: 'restyle', label: '按要求改写' },
];

export default function InlineRevision({ chapterId, selection, prepare, onSaved, onClose }: {
  chapterId: string; selection: TextSelection; prepare: () => Promise<Chapter | undefined>;
  onSaved: (chapter: Chapter, selection: TextSelection) => void; onClose: () => void;
}) {
  const [instruction, setInstruction] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState<{ result: string; revision: string } | null>(null);
  const [undo, setUndo] = useState<{ selection: TextSelection; revision: string } | null>(null);
  const original = useRef(selection).current;

  async function generate(mode: RevisionMode) {
    setError('');
    setBusy(true);
    try {
      const chapter = await prepare();
      if (!chapter || chapter.content.slice(original.start, original.end) !== original.text) {
        throw Error('选段已变化，请关闭后重新选择');
      }
      setDraft(await api.post('/tools/rewrite', { chapter_id: chapterId, mode, selection: original, instruction }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function apply(revert = false) {
    const request = revert ? undo : draft;
    if (!request || busy) return;
    setError('');
    setBusy(true);
    try {
      await prepare();
      const selection = revert ? undo!.selection : original;
      const text = revert ? original.text : draft!.result;
      const result = await api.post<{ chapter: Chapter; revision: string }>('/tools/apply', {
        chapter_id: chapterId, mode: 'selection', selection, text, revision: request.revision,
      });
      const changed = { start: selection.start, end: selection.start + text.length, text };
      onSaved(result.chapter, changed);
      if (revert) onClose();
      else setUndo({ selection: changed, revision: result.revision });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return <section className="border-t border-accent/30 bg-surface px-4 py-3" aria-label="选段改稿">
    <div className="mb-2 flex items-center justify-between gap-2">
      <h3 className="text-sm font-semibold">{undo ? '已替换选段' : '选段改稿'}</h3>
      <Button variant="ghost" disabled={busy} onClick={onClose}>关闭</Button>
    </div>
    {!undo && <>
      <Input value={instruction} onChange={setInstruction} label="改稿要求（可选）" placeholder="例如：保留我的语气，缩短一点" />
      <div className="my-2 flex flex-wrap gap-2">
        {actions.map(action => <Button key={action.id} variant="subtle" disabled={busy || (action.id === 'restyle' && !instruction.trim())}
          onClick={() => generate(action.id)}>{action.label}</Button>)}
      </div>
      <div className="grid max-h-56 gap-2 overflow-y-auto sm:grid-cols-2">
        <div><p className="text-xs text-ink/60">原文</p><p className="whitespace-pre-wrap rounded-lg bg-paper p-2 text-sm">{original.text}</p></div>
        {draft && <Input label="改后（可编辑）" value={draft.result} onChange={result => setDraft({ ...draft, result })} textarea rows={5} />}
      </div>
    </>}
    {error && <p role="alert" className="mt-2 text-sm text-red-600">{error}</p>}
    {busy && <p role="status" className="mt-2 text-sm text-ink/55">正在处理…</p>}
    {undo ? <Button variant="subtle" disabled={busy} onClick={() => apply(true)}>撤销这次改动</Button>
      : draft && <Button disabled={busy || !draft.result.trim() || draft.result === original.text} onClick={() => apply()}>替换这一段</Button>}
  </section>;
}
