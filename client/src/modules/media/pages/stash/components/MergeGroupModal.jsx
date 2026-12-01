import { useState } from 'react';
import config from '../../../../../config';

export default function MergeGroupModal({ group, onClose, onMerged }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [selected, setSelected] = useState([]);
  const [primaryId, setPrimaryId] = useState(group.id);
  const [searching, setSearching] = useState(false);
  const [searched, setSearched] = useState(false);
  const [merging, setMerging] = useState(false);
  const [error, setError] = useState('');
  const movies = [group, ...selected];

  const search = async event => {
    event.preventDefault();
    setSearching(true);
    setSearched(false);
    setError('');
    setResults([]);
    try {
      const params = new URLSearchParams({ search: query.trim(), limit: '20' });
      const response = await fetch(`${config.apiBaseUrl}/api/stash/groups?${params}`);
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.error || 'Failed to search movies');
      setResults(result.data.groups.filter(movie => movie.id !== group.id));
      setSearched(true);
    } catch (err) {
      setError(err.message);
    } finally {
      setSearching(false);
    }
  };

  const merge = async () => {
    const primary = movies.find(movie => movie.id === primaryId);
    const others = movies.filter(movie => movie.id !== primaryId);
    if (!window.confirm(
      `Merge ${movies.length} movies into "${primary.name}"?\n\n` +
      `Movies to delete: ${others.map(movie => movie.name).join(', ')}\n\n` +
      'Scenes and video files will be kept. URLs, tags, aliases and performer links will be combined in Stash and this app. ' +
      'The retained movie keeps its metadata and cover art. This cannot be undone.'
    )) return;

    setMerging(true);
    setError('');
    try {
      const response = await fetch(`${config.apiBaseUrl}/api/stash/groups/merge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ primaryGroupId: primaryId, mergeGroupIds: others.map(movie => movie.id) })
      });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.error || 'Failed to merge movies');
      onMerged(result.data.group);
    } catch (err) {
      setError(err.message);
    } finally {
      setMerging(false);
    }
  };

  return (
    <div className="modal-overlay">
      <div className="modal-content" role="dialog" aria-modal="true" aria-labelledby="merge-movies-title"
        style={{ maxWidth: '650px', maxHeight: '90vh', overflowY: 'auto' }}>
        <div className="modal-header">
          <h2 id="merge-movies-title">Merge Movies</h2>
          <button type="button" className="btn-close" onClick={onClose} disabled={merging} aria-label="Close">X</button>
        </div>
        <div className="modal-body">
          <p>Find movies to combine with <strong>{group.name}</strong>, then choose which movie to keep.</p>
          <form onSubmit={search} style={{ display: 'flex', gap: '8px', marginBottom: '1rem' }}>
            <input aria-label="Search movies to merge" placeholder="Search movies..." value={query}
              onChange={event => setQuery(event.target.value)} disabled={merging || searching} style={{ flex: 1 }} />
            <button type="submit" disabled={merging || searching || !query.trim()}>
              {searching ? 'Searching...' : 'Search'}
            </button>
          </form>
          {error && <p role="alert" style={{ color: '#b91c1c' }}>{error}</p>}
          {results.length > 0 && (
            <ul style={{ maxHeight: '200px', overflowY: 'auto', listStyle: 'none', padding: 0 }}>
              {results.filter(movie => !selected.some(item => item.id === movie.id)).map(movie => (
                <li key={movie.id} style={{ marginBottom: '8px' }}>
                  <button type="button" disabled={merging} onClick={() => setSelected(previous => [...previous, movie])}>
                    Add: {movie.name} (ID {movie.id})
                  </button>
                </li>
              ))}
            </ul>
          )}
          {searched && results.length === 0 && <p>No matching movies found.</p>}
          <h3>Movies to merge</h3>
          <ul>
            {movies.map(movie => (
              <li key={movie.id} style={{ marginBottom: '8px' }}>
                {movie.name} (ID {movie.id}){' '}
                {movie.id !== group.id && (
                  <button type="button" disabled={merging} onClick={() => {
                    setSelected(previous => previous.filter(item => item.id !== movie.id));
                    if (primaryId === movie.id) setPrimaryId(group.id);
                  }}>Remove</button>
                )}
              </li>
            ))}
          </ul>
          <label>
            Movie to keep (ID and metadata retained):
            <select value={primaryId} onChange={event => setPrimaryId(event.target.value)} disabled={merging}
              style={{ display: 'block', width: '100%', marginTop: '8px' }}>
              {movies.map(movie => <option key={movie.id} value={movie.id}>{movie.name} (ID {movie.id})</option>)}
            </select>
          </label>
          <p>Other movie records will be deleted from Stash and this app. Scene records and files are not deleted.</p>
        </div>
        <div className="modal-actions">
          <button type="button" className="btn-accept" disabled={merging || searching || selected.length === 0} onClick={merge}>
            {merging ? 'Merging...' : `Merge ${movies.length} Movies`}
          </button>
          <button type="button" className="btn-cancel" disabled={merging} onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>
  );
}
