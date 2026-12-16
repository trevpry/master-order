import { useEffect, useRef, useState } from 'react';
import config from '../../../../../config';

export default function GalleryPerformerParser({ galleryId, onApplied }) {
  const [matches, setMatches] = useState(null);
  const [selected, setSelected] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [message, setMessage] = useState(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const request = async (action, body) => {
    const response = await fetch(`${config.apiBaseUrl}/api/stash/library/galleries/${encodeURIComponent(galleryId)}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      ...(body && { body: JSON.stringify(body) })
    });
    const result = await response.json();
    if (!response.ok || !result.success) throw new Error(result.error || 'Gallery performer operation failed');
    return result.data;
  };

  const parse = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    setMatches(null);
    setSelected([]);
    try {
      const result = await request('parse-performers');
      if (mounted.current) setMatches(result.performers);
    } catch (err) {
      if (mounted.current) setError(err.message);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const apply = async () => {
    if (busy || selected.length === 0) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await request('image-performers', { performerIds: selected });
      if (mounted.current) {
        setSelected([]);
        setMessage(`Added performers to ${result.updated} ${result.updated === 1 ? 'image' : 'images'} in Stash and the local database.`);
        onApplied();
      }
    } catch (err) {
      if (mounted.current) {
        setError(err.message);
        onApplied();
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <div className="stash-gallery-performer-parser">
      <button type="button" disabled={busy} onClick={parse}>Parse Performers</button>
      {busy && <span role="status">Working...</span>}
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      {matches && (
        matches.length === 0 ? <p>No existing performers found in the gallery name.</p> : (
          <div className="stash-gallery-performer-options">
            <p>Select performers to add to every image in this gallery, regardless of the current page or filters. Existing performers are kept.</p>
            {matches.map(performer => (
              <label key={performer.id}>
                <input type="checkbox" checked={selected.includes(performer.id)} disabled={busy} onChange={event => {
                  setSelected(current => event.target.checked
                    ? [...current, performer.id]
                    : current.filter(id => id !== performer.id));
                }} />
                <span>{performer.name}{performer.disambiguation ? ` (${performer.disambiguation})` : ''}{performer.matchedAs ? ` — matched as ${performer.matchedAs}` : ''}</span>
              </label>
            ))}
            <button type="button" disabled={busy || selected.length === 0} onClick={apply}>Add selected performers to all images</button>
          </div>
        )
      )}
    </div>
  );
}
