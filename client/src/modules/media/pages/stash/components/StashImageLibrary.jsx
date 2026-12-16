import { useEffect, useState } from 'react';
import config from '../../../../../config';
import './StashImageLibrary.css';

const proxyUrl = (url) => `${config.apiBaseUrl}/api/stash/image-proxy/${encodeURIComponent(url)}`;
const imageUrl = (id) => `${config.apiBaseUrl}/api/stash/image-proxy/image/${encodeURIComponent(id)}/image`;

export default function StashImageLibrary() {
  const [view, setView] = useState('images');
  const [gallery, setGallery] = useState(null);
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(40);
  const [search, setSearch] = useState('');
  const [imageMissing, setImageMissing] = useState(false);
  const [galleryMissing, setGalleryMissing] = useState(false);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [retry, setRetry] = useState(0);
  const mode = gallery ? 'images' : view;
  const missing = mode === 'images' ? imageMissing : galleryMissing;

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({
          page: String(page), perPage: String(perPage), missingPerformers: String(missing)
        });
        if (search.trim()) params.set('search', search.trim());
        if (gallery) params.set('galleryId', gallery.id);
        const response = await fetch(`${config.apiBaseUrl}/api/stash/library/${mode}?${params}`, {
          signal: controller.signal
        });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || `Failed to load ${mode}`);
        setData(result.data);
      } catch (err) {
        if (err.name !== 'AbortError') setError(err.message);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [mode, gallery, page, perPage, search, missing, retry]);

  const changeView = next => {
    setView(next);
    setGallery(null);
    setPage(1);
    setSearch('');
  };
  const totalPages = Math.max(1, Math.ceil((data?.total || 0) / perPage));

  return (
    <section className="stash-image-library" aria-label="Image library">
      <div className="stash-image-library-controls">
        <div className="stash-image-library-views" aria-label="Image library view">
          <button type="button" className={view === 'images' ? 'active' : ''} aria-pressed={view === 'images'} onClick={() => changeView('images')}>All images</button>
          <button type="button" className={view === 'galleries' ? 'active' : ''} aria-pressed={view === 'galleries'} onClick={() => changeView('galleries')}>Galleries</button>
        </div>
        <label>
          <span>Search {mode}</span>
          <input type="search" value={search} onChange={event => { setSearch(event.target.value); setPage(1); }} placeholder={`Search ${mode}`} />
        </label>
        <label>
          <span>Per page</span>
          <select value={perPage} onChange={event => { setPerPage(Number(event.target.value)); setPage(1); }}>
            {[20, 40, 80, 100].map(size => <option value={size} key={size}>{size}</option>)}
          </select>
        </label>
        <label className="stash-image-library-checkbox">
          <input type="checkbox" checked={missing} onChange={event => {
            (mode === 'images' ? setImageMissing : setGalleryMissing)(event.target.checked);
            setPage(1);
          }} />
          {mode === 'images' ? 'Images' : 'Galleries'} missing performers
        </label>
      </div>

      {gallery && (
        <div className="stash-image-library-gallery-heading">
          <button type="button" onClick={() => { setGallery(null); setPage(1); setSearch(''); }}>&larr; All galleries</button>
          <h3>{gallery.title || 'Untitled gallery'}</h3>
        </div>
      )}
      {loading ? <p role="status">Loading {mode}...</p> : error ? (
        <div role="alert"><p>{error}</p><button type="button" onClick={() => setRetry(value => value + 1)}>Retry</button></div>
      ) : (
        <>
          {data.items.length === 0 ? <p>No {mode} found.</p> : (
            <div className="stash-image-library-grid">
              {data.items.map(item => {
                const title = item.title || (mode === 'images' ? 'Untitled image' : 'Untitled gallery');
                const thumbnail = mode === 'images' ? item.thumbnail : item.cover;
                const previewUrl = thumbnail ? proxyUrl(thumbnail) : mode === 'images' ? imageUrl(item.id) : null;
                const content = <>
                  <div className="stash-image-library-thumbnail">
                    {previewUrl ? <img src={previewUrl} alt="" loading="lazy" /> : <span>No preview</span>}
                  </div>
                  <div className="stash-image-library-caption">
                    <strong>{title}</strong>
                    <span>{item.performerCount} {item.performerCount === 1 ? 'performer' : 'performers'}</span>
                    <span>{mode === 'images'
                      ? `${item.galleryCount} ${item.galleryCount === 1 ? 'gallery' : 'galleries'}`
                      : `${item.imageCount} ${item.imageCount === 1 ? 'image' : 'images'}`}</span>
                  </div>
                </>;
                return mode === 'images' ? (
                  <a className="stash-image-library-card" key={item.id} href={imageUrl(item.id)} target="_blank" rel="noopener noreferrer" aria-label={`Open ${title}`}>
                    {content}
                  </a>
                ) : (
                  <button type="button" className="stash-image-library-card" key={item.id} onClick={() => { setGallery(item); setPage(1); setSearch(''); }}>
                    {content}
                  </button>
                );
              })}
            </div>
          )}
          {(data.total > 0 || page > 1) && (
            <nav className="stash-image-library-pagination" aria-label={`${mode} pages`}>
              <button type="button" disabled={page <= 1} onClick={() => setPage(value => value - 1)}>&larr; Previous</button>
              <span>Page {page} of {totalPages} ({data.total.toLocaleString()} {mode})</span>
              <button type="button" disabled={page >= totalPages} onClick={() => setPage(value => value + 1)}>Next &rarr;</button>
            </nav>
          )}
        </>
      )}
    </section>
  );
}
