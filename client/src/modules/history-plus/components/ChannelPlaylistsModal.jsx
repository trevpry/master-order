import React, { useEffect, useMemo, useState } from 'react';
import { historyPlusApi } from '../services/historyPlusApi';
import './ChannelPlaylistsModal.css';

const ChannelPlaylistsModal = ({ channel, onClose, onSaved }) => {
  const [playlists, setPlaylists] = useState([]);
  const [selected, setSelected] = useState(new Set());
  const [filter, setFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    historyPlusApi.getChannelPlaylists(channel.id)
      .then(result => {
        if (cancelled) return;
        setPlaylists(result.playlists || []);
        setSelected(new Set((result.playlists || []).filter(p => p.selected).map(p => p.id)));
      })
      .catch(err => !cancelled && setError(err.message))
      .finally(() => !cancelled && setLoading(false));
    return () => { cancelled = true; };
  }, [channel.id]);

  const visible = useMemo(() => {
    const term = filter.trim().toLowerCase();
    return term ? playlists.filter(p => p.title.toLowerCase().includes(term)) : playlists;
  }, [playlists, filter]);

  const toggle = id => setSelected(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const setVisible = checked => setSelected(prev => {
    const next = new Set(prev);
    visible.forEach(p => (checked ? next.add(p.id) : next.delete(p.id)));
    return next;
  });

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const chosen = playlists.filter(p => selected.has(p.id)).map(({ id, title }) => ({ id, title }));
      onSaved(await historyPlusApi.saveChannelPlaylists(channel.id, chosen));
    } catch (err) {
      setError(err.message);
      setSaving(false);
    }
  };

  return (
    <div className="playlists-modal-backdrop" onClick={() => !saving && onClose()}>
      <div className="playlists-modal" role="dialog" aria-modal="true" aria-label={`Playlists for ${channel.name}`} onClick={e => e.stopPropagation()}>
        <h2>Playlists — {channel.name}</h2>
        <p className="playlists-hint">
          Scraping this channel only adds videos from the selected playlists. Select none to scrape the whole channel.
        </p>

        {loading && <p>Loading playlists from YouTube...</p>}
        {error && <div className="playlists-error">{error}</div>}

        {!loading && (
          <>
            <div className="playlists-toolbar">
              <input type="search" placeholder="Filter playlists" value={filter} onChange={e => setFilter(e.target.value)} />
              <button type="button" className="btn btn-outline" onClick={() => setVisible(true)} disabled={!visible.length}>Select all</button>
              <button type="button" className="btn btn-outline" onClick={() => setVisible(false)} disabled={!visible.length}>Clear</button>
            </div>
            <div className="playlists-list">
              {visible.length === 0 && <p className="playlists-empty">{playlists.length ? 'No playlists match the filter.' : 'No playlists found on this channel.'}</p>}
              {visible.map(playlist => (
                <label key={playlist.id} className="playlists-item">
                  <input type="checkbox" checked={selected.has(playlist.id)} onChange={() => toggle(playlist.id)} />
                  <span className="playlists-title">{playlist.title}</span>
                  {playlist.missing
                    ? <span className="playlists-count">no longer on channel</span>
                    : playlist.videoCount != null && <span className="playlists-count">{playlist.videoCount} videos</span>}
                </label>
              ))}
            </div>
          </>
        )}

        <div className="playlists-footer">
          <span>{selected.size ? `${selected.size} selected` : 'Whole channel'}</span>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={saving}>Cancel</button>
          <button type="button" className="btn btn-primary" onClick={save} disabled={loading || saving}>{saving ? 'Saving...' : 'Save'}</button>
        </div>
      </div>
    </div>
  );
};

export default ChannelPlaylistsModal;
