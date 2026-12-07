import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import CompanionViewer from './CompanionViewer';
import CompanionStudio from './CompanionStudio';
import { loreRequest, parseImport } from './api';
import './loreCompanions.css';

export default function LoreCompanions() {
  const { companionId } = useParams();
  const navigate = useNavigate();
  const [companions, setCompanions] = useState([]);
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [orderId, setOrderId] = useState('');
  const [nextTitle, setNextTitle] = useState('');
  const [initialJson, setInitialJson] = useState('');
  const [busy, setBusy] = useState(false);
  const selected = companions.find(companion => companion.id === companionId);

  async function load() {
    setLoading(true); setError('');
    try {
      const [records, choices] = await Promise.all([loreRequest(), loreRequest('/orders')]);
      setCompanions(records); setOrders(choices);
    } catch (err) { setError(err.message); } finally { setLoading(false); }
  }
  useEffect(() => { load(); }, []);

  function onSaved(companion, message) {
    setCompanions(current => current.map(item => item.id === companion.id ? companion : item));
    setStatus(message);
  }

  async function create(event) {
    event.preventDefault(); setBusy(true); setError(''); setStatus('');
    try {
      const parsed = initialJson.trim() ? parseImport(initialJson) : undefined;
      const record = await loreRequest('', { method: 'POST', body: JSON.stringify({
        name, nextTitle, customOrderId: orderId ? Number(orderId) : null,
        universeData: parsed?.UNIVERSE_DATA || parsed
      }) });
      setCompanions(current => [...current, record]); setCreating(false);
      setName(''); setOrderId(''); setNextTitle(''); setInitialJson('');
      setStatus('Companion created. Export a prompt to add completed lore.');
      navigate(`/media/lore-companions/${record.id}`);
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }

  return <div className="lore-page">
    <header className="lore-page-header"><div><span className="lore-eyebrow">Your worlds, your progress</span><h1>Lore Companion</h1>
      <p>Milestone-based lore libraries with character snapshots and an external-AI update workflow.</p></div>
      <button type="button" onClick={() => setCreating(value => !value)}>{creating ? 'Cancel creation' : 'New companion'}</button>
    </header>
    {error && <div role="alert" className="lore-error">{error}<button type="button" onClick={load}>Reload library</button></div>}
    {status && <p role="status" className="lore-success">{status}</p>}
    {creating && <form className="lore-panel" onSubmit={create}>
      <h2>Create a companion</h2>
      <div className="lore-grid">
        <label>Universe / companion name<input required maxLength={200} value={name} onChange={event => setName(event.target.value)} placeholder="e.g. Dune" /></label>
        <label>Custom order<select value={orderId} onChange={event => setOrderId(event.target.value)}><option value="">No linked order</option>{orders.map(order => <option key={order.id} value={order.id}>{order.name}</option>)}</select></label>
        <label>First upcoming title<input value={nextTitle} onChange={event => setNextTitle(event.target.value)} /></label>
      </div>
      <label>Initial UNIVERSE_DATA JSON (optional)<textarea rows={5} value={initialJson} onChange={event => setInitialJson(event.target.value)} placeholder="Leave empty to start fresh, or paste exported data to clone a universe." /></label>
      <button disabled={busy || loading} type="submit">{busy ? 'Creating...' : 'Create companion'}</button>
    </form>}
    {loading ? <p role="status">Loading companions...</p> : <>
      <div className="lore-library">
        {companions.map(companion => <Link className={`lore-library-card ${companion.id === companionId ? 'selected' : ''}`} key={companion.id} to={`/media/lore-companions/${companion.id}`}>
          <span className="lore-eyebrow">{companion.universeData.meta.universeName}</span><h2>{companion.name}</h2>
          <p>{companion.universeData.stories.length} works / milestone #{companion.universeData.meta.activeMilestone}</p>
          <small>{companion.customOrder ? `Order: ${companion.customOrder.name}` : 'No linked order'}</small>
        </Link>)}
      </div>
      {selected ? <><div className="lore-toolbar"><Link to="/media/lore-companions">Back to library</Link><button type="button" onClick={load}>Reload saved data</button></div>
        <CompanionViewer key={`${selected.id}:${selected.revision}`} data={selected.universeData} />
        <CompanionStudio key={`studio:${selected.id}:${selected.revision}`} companion={selected} orders={orders} onSaved={onSaved} />
      </> : companionId ? <p role="alert">Companion not found. Select a companion above.</p> : <p className="lore-muted">Open a companion above, or create one for another universe.</p>}
    </>}
  </div>;
}
