import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import config from '../../../../../config';

export default function CreatePerformerButton({ page }) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState(null);
  const submitting = useRef(false);

  const close = () => {
    if (submitting.current) return;
    setOpen(false);
    setName('');
    setUrl('');
    setError(null);
  };

  const create = async event => {
    event.preventDefault();
    if (submitting.current) return;
    const trimmedName = name.trim();
    const trimmedUrl = url.trim();
    if (!trimmedName) {
      setError('Enter a performer name.');
      return;
    }
    if (trimmedUrl) {
      let parsed;
      try {
        parsed = new URL(trimmedUrl);
      } catch {
        setError('Enter a valid HTTP or HTTPS profile URL.');
        return;
      }
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        setError('Enter a valid HTTP or HTTPS profile URL.');
        return;
      }
    }

    submitting.current = true;
    setCreating(true);
    setError(null);
    try {
      let response, result;
      try {
        response = await fetch(`${config.apiBaseUrl}/api/stash/performers/create`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: trimmedName, ...(trimmedUrl ? { url: trimmedUrl } : {}) })
        });
        result = await response.json();
      } catch (err) {
        throw new Error(`Could not confirm whether the performer was created. Check Stash before retrying. ${err.message}`);
      }
      if (!response.ok || !result.success) throw new Error(result.error || 'Failed to create performer.');
      const performerId = result.data?.performer?.id;
      if (!performerId) throw new Error('The performer may have been created, but no ID was returned. Check Stash before retrying.');
      navigate(`/media/stash/performers/${encodeURIComponent(performerId)}?fromPage=${encodeURIComponent(page || 1)}&scrapeAll=1`);
    } catch (err) {
      setError(err.message || 'Failed to create performer.');
    } finally {
      submitting.current = false;
      setCreating(false);
    }
  };

  return (
    <>
      <button type="button" className="btn btn-primary" onClick={() => setOpen(true)}>Create &amp; Scrape Performer</button>
      {open && (
        <div className="modal-overlay" onKeyDown={event => { if (event.key === 'Escape') close(); }}>
          <div className="modal-content" role="dialog" aria-modal="true" aria-labelledby="create-performer-title">
            <div className="modal-header">
              <h3 id="create-performer-title">Create &amp; Scrape Performer</h3>
              <button type="button" className="modal-close" aria-label="Close" disabled={creating} onClick={close}>×</button>
            </div>
            <form onSubmit={create}>
              <div className="modal-body">
                <p>Create the performer in Stash, then review results from Scrape All.</p>
                <label style={{ display: 'block', marginBottom: '1rem' }}>
                  Name
                  <input style={{ display: 'block', width: '100%' }} type="text" value={name}
                    onChange={event => setName(event.target.value)} disabled={creating} autoFocus />
                </label>
                <label style={{ display: 'block' }}>
                  Profile URL (optional)
                  <input style={{ display: 'block', width: '100%' }} type="url" value={url}
                    onChange={event => setUrl(event.target.value)} disabled={creating} placeholder="https://" />
                </label>
                {error && <p role="alert">{error}</p>}
              </div>
              <div className="modal-actions" style={{ padding: '0 1.5rem 1.5rem' }}>
                <button type="button" disabled={creating} onClick={close}>Cancel</button>
                <button type="submit" className="btn btn-primary" disabled={creating || !name.trim()}>
                  {creating ? 'Creating…' : 'Create & Scrape'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
