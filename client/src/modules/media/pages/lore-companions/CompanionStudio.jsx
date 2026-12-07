import { useEffect, useState } from 'react';
import { downloadText, loreRequest, parseImport } from './api';

function OrderProgress({ order }) {
  if (!order) return <p className="lore-muted">Link a custom order to include its live completion status in AI exports.</p>;
  return <div className="lore-order-progress"><h4>{order.name}</h4><ol>{order.items.map(item => <li key={item.id}>
    <span>{item.completed ? 'Completed' : item.percentRead > 0 ? `${item.percentRead}% read` : 'Not completed'}: </span>
    {item.customTitle || item.storyTitle || item.webTitle || item.title}
    {item.seriesTitle && <small> / {item.seriesTitle} S{item.seasonNumber} E{item.episodeNumber}</small>}
    {item.subOrder && <OrderProgress order={item.subOrder} />}
  </li>)}</ol></div>;
}

export default function CompanionStudio({ companion, orders, onSaved }) {
  const [name, setName] = useState(companion.name);
  const [orderId, setOrderId] = useState(companion.customOrderId || '');
  const [completedWork, setCompletedWork] = useState(companion.universeData.meta.nextTitle);
  const [nextTitle, setNextTitle] = useState('');
  const [notes, setNotes] = useState('');
  const [exported, setExported] = useState(null);
  const [importText, setImportText] = useState('');
  const [preview, setPreview] = useState(null);
  const [order, setOrder] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');

  useEffect(() => {
    let active = true;
    loreRequest(`/${companion.id}/order-progress`).then(value => { if (active) setOrder(value); }).catch(err => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [companion.id]);

  async function run(action) {
    setBusy(true); setError(''); setStatus('');
    try { await action(); } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  async function inspect(text) {
    const parsed = parseImport(text);
    const envelope = parsed?.UNIVERSE_DATA ? parsed : { companionId: companion.id, revision: exported?.response.revision ?? companion.revision, UNIVERSE_DATA: parsed };
    if (envelope.companionId && envelope.companionId !== companion.id) throw new Error('This response belongs to another companion.');
    if (envelope.revision !== companion.revision) throw new Error('This response uses an older revision. Reload and export a fresh prompt.');
    setPreview(await loreRequest(`/${companion.id}/import/preview`, { method: 'POST', body: JSON.stringify(envelope) }));
  }

  return <section className="lore-panel lore-studio">
    <h2>Companion studio</h2>
    <p>Export the prompt and data together, run it in your AI tool, then preview and import its JSON response. No AI calls are made by this page.</p>
    {error && <p role="alert" className="lore-error">{error}</p>}
    {status && <p role="status" className="lore-success">{status}</p>}
    <form onSubmit={event => { event.preventDefault(); run(async () => {
      const updated = await loreRequest(`/${companion.id}`, { method: 'PUT', body: JSON.stringify({ name, customOrderId: orderId ? Number(orderId) : null, revision: companion.revision }) });
      onSaved(updated, 'Companion settings saved.');
    }); }}>
      <div className="lore-grid">
        <label>Companion name<input required maxLength={200} value={name} onChange={event => setName(event.target.value)} /></label>
        <label>Linked custom order<select value={orderId} onChange={event => setOrderId(event.target.value)}>
          <option value="">No linked order</option>{orders.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
        </select></label>
      </div>
      <button disabled={busy} type="submit">Save settings</button>
      {companion.customOrder && <a className="lore-link" href={`/media/custom-orders/${companion.customOrder.id}`}>Open custom order</a>}
    </form>
    <details><summary>Live custom-order progress (included in export)</summary><OrderProgress order={order} />
      <button disabled={busy} type="button" onClick={() => run(async () => { setOrder(await loreRequest(`/${companion.id}/order-progress`)); setStatus('Order progress refreshed.'); })}>Refresh progress</button>
    </details>
    <h3>1. Export AI update prompt</h3>
    <form onSubmit={event => { event.preventDefault(); run(async () => {
      const result = await loreRequest(`/${companion.id}/export`, { method: 'POST', body: JSON.stringify({ completedWork, nextTitle, notes }) });
      setExported(result); setOrder(result.customOrder); setStatus('Prompt ready. Copy or download it below.');
    }); }}>
      <div className="lore-grid">
        <label>Just completed<input required value={completedWork} onChange={event => { setCompletedWork(event.target.value); setExported(null); }} placeholder="Book, comic, episode or other work" /></label>
        <label>Next upcoming title<input value={nextTitle} onChange={event => { setNextTitle(event.target.value); setExported(null); }} placeholder="Leave blank if none" /></label>
      </div>
      <label>Your observations / update context<textarea value={notes} onChange={event => { setNotes(event.target.value); setExported(null); }} rows={3} placeholder="What you learned, corrections for the new milestone, or points to track" /></label>
      <button type="submit" disabled={busy || !completedWork.trim()}>Generate prompt + relevant data</button>
    </form>
    {exported && <div>
      <label>Complete AI prompt<textarea readOnly rows={12} value={exported.prompt} /></label>
      <div className="lore-toolbar">
        <button disabled={busy} type="button" onClick={() => run(async () => { await navigator.clipboard.writeText(exported.prompt); setStatus('Prompt and data copied.'); })}>Copy prompt + data</button>
        <button type="button" onClick={() => downloadText(exported.prompt, `${companion.id}-ai-update.txt`)}>Download prompt</button>
      </div>
    </div>}
    <button type="button" onClick={() => downloadText(JSON.stringify({ companionId: companion.id, revision: companion.revision, UNIVERSE_DATA: companion.universeData }, null, 2), `${companion.id}-data.json`, 'application/json')}>Download current data / backup</button>
    <h3>2. Import updated AI data</h3>
    <p className="lore-muted">Paste JSON (a JSON code fence is accepted) or load a JSON file. Existing milestone history is protected by server validation. Imports never change custom-order completion.</p>
    <label>Load JSON file<input type="file" accept=".json,application/json" disabled={busy} onChange={event => {
      const file = event.target.files[0];
      if (file) run(async () => {
        if (file.size > 2 * 1024 * 1024) throw new Error('Import file must be smaller than 2 MB.');
        const text = await file.text(); setImportText(text); setPreview(null); await inspect(text);
      });
      event.target.value = '';
    }} /></label>
    <label>AI response<textarea rows={10} value={importText} onChange={event => { setImportText(event.target.value); setPreview(null); }} placeholder='{"companionId":"...", "revision":1, "UNIVERSE_DATA":{...}}' /></label>
    <button disabled={busy || !importText.trim()} type="button" onClick={() => run(async () => inspect(importText))}>Preview import</button>
    {preview && <div className="lore-import-preview">
      <h4>Import preview: {preview.UNIVERSE_DATA.meta.universeName}</h4>
      <p>{preview.UNIVERSE_DATA.stories.length} completed works / {preview.UNIVERSE_DATA.characters.length} figures / active milestone #{preview.UNIVERSE_DATA.meta.activeMilestone}</p>
      <p>Next title: {preview.UNIVERSE_DATA.meta.nextTitle || 'None'}</p>
      <p>New works: {preview.UNIVERSE_DATA.stories.filter(story => !companion.universeData.stories.some(old => old.id === story.id)).map(story => story.fullTitle).join(' / ') || 'None'}</p>
      <button disabled={busy} type="button" onClick={() => run(async () => {
        const updated = await loreRequest(`/${companion.id}/import`, { method: 'POST', body: JSON.stringify(preview) });
        onSaved(updated, 'Updated lore imported and saved.');
      })}>Validate and save updated companion</button>
      <p className="lore-muted">Structural validation cannot verify lore accuracy or detect every spoiler. Review the AI response before saving.</p>
    </div>}
  </section>;
}
