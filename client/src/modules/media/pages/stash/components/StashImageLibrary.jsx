import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigationType, useSearchParams } from 'react-router-dom';
import config from '../../../../../config';
import GalleryPerformerParser from './GalleryPerformerParser';
import ImageLibraryPerformers from './ImageLibraryPerformers';
import { readImageLibraryParams, updateImageLibraryParams } from '../utils/imageLibraryNavigation';
import './StashImageLibrary.css';

const proxyUrl = (url) => `${config.apiBaseUrl}/api/stash/image-proxy/${encodeURIComponent(url)}`;
const imageUrl = (id) => `${config.apiBaseUrl}/api/stash/image-proxy/image/${encodeURIComponent(id)}/image`;

function displayTitle(item, mode) {
  if (item.title?.trim()) return item.title;
  const paths = mode === 'galleries' ? [...(item.filePaths || []), item.folderPath] : item.filePaths || [];
  for (const path of paths) {
    const name = path?.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
    if (name) return name;
  }
  return mode === 'images' ? 'Untitled image' : 'Untitled gallery';
}

function FilePaths({ item, mode, showPaths = true }) {
  const filePaths = item.filePaths || [];
  return (
    <>
      {mode === 'galleries' && item.folderPath && <span className="stash-image-library-path">Folder: {item.folderPath}</span>}
      {filePaths.map((path, index) => (
        <span key={`${path}-${index}`} className="stash-image-library-path">
          {mode === 'images' && <>File: {path.split(/[\\/]/).pop()}{showPaths && <br />}</>}
          {showPaths && <>Path: {path}</>}
        </span>
      ))}
      {showPaths && !item.folderPath && filePaths.length === 0 && <span>Path unavailable</span>}
    </>
  );
}

export default function StashImageLibrary({ stashUrl }) {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigationType = useNavigationType();
  const { view, galleryId, page, perPage, search, imageMissing, galleryMissing } = readImageLibraryParams(params);
  const [gallery, setGallery] = useState(null);
  const [galleryError, setGalleryError] = useState(null);
  const [galleryRetry, setGalleryRetry] = useState(0);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [retry, setRetry] = useState(0);
  const editingSearch = useRef(false);
  const mode = galleryId ? 'images' : view;
  const missing = mode === 'images' ? imageMissing : galleryMissing;

  useEffect(() => {
    if (navigationType === 'POP') editingSearch.current = false;
  }, [location.key, navigationType]);

  useEffect(() => {
    if (!galleryId) return;
    const controller = new AbortController();
    setGallery(null);
    setGalleryError(null);
    (async () => {
      try {
        const response = await fetch(`${config.apiBaseUrl}/api/stash/library/galleries/${encodeURIComponent(galleryId)}`, {
          signal: controller.signal
        });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || 'Failed to load gallery');
        setGallery(result.data);
      } catch (err) {
        if (err.name !== 'AbortError') setGalleryError(err.message);
      }
    })();
    return () => controller.abort();
  }, [galleryId, galleryRetry]);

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
        if (galleryId) params.set('galleryId', galleryId);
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
  }, [mode, galleryId, page, perPage, search, missing, retry]);

  const updateParams = (updates, options = {}) => {
    const next = updateImageLibraryParams(params, updates);
    if (next.toString() !== params.toString()) {
      setParams(next, { state: location.state, ...options });
    }
  };
  const changeView = next => {
    if (next === view && !galleryId) return;
    updateParams({ imageView: next === 'galleries' ? 'galleries' : null, gallery: null, imagePage: null, imageSearch: null });
  };
  const openGallery = item => {
    updateParams({ imageView: 'galleries', gallery: item.id, imagePage: null, imageSearch: null }, {
      state: { ...location.state, imageGalleryReturn: location.search }
    });
  };
  const returnToGalleries = () => {
    if (typeof location.state?.imageGalleryReturn === 'string') {
      setParams(new URLSearchParams(location.state.imageGalleryReturn));
    } else {
      updateParams({ imageView: 'galleries', gallery: null, imagePage: null, imageSearch: null });
    }
  };
  const totalPages = Math.max(1, Math.ceil((data?.total || 0) / perPage));
  const stashLink = (type, id) => stashUrl ? `${stashUrl.replace(/\/+$/, '')}/${type}/${encodeURIComponent(id)}` : null;

  return (
    <section className="stash-image-library" aria-label="Image library">
      <div className="stash-image-library-controls">
        <div className="stash-image-library-views" aria-label="Image library view">
          <button type="button" className={view === 'images' ? 'active' : ''} aria-pressed={view === 'images'} onClick={() => changeView('images')}>All images</button>
          <button type="button" className={view === 'galleries' ? 'active' : ''} aria-pressed={view === 'galleries'} onClick={() => changeView('galleries')}>Galleries</button>
        </div>
        <label>
          <span>Search {mode}</span>
          <input type="search" value={search} onChange={event => {
            updateParams({ imageSearch: event.target.value, imagePage: null }, { replace: editingSearch.current });
            editingSearch.current = true;
          }} onBlur={() => { editingSearch.current = false; }} placeholder={`Search ${mode}`} />
        </label>
        <label>
          <span>Per page</span>
          <select value={perPage} onChange={event => updateParams({ imagePerPage: event.target.value, imagePage: null })}>
            {[20, 40, 80, 100].map(size => <option value={size} key={size}>{size}</option>)}
          </select>
        </label>
        <label className="stash-image-library-checkbox" title={mode === 'galleries' ? 'Galleries without linked performers are excluded when all their images have performers. Empty galleries are included.' : undefined}>
          <input type="checkbox" checked={missing} onChange={event =>
            updateParams({ [mode === 'images' ? 'imageMissing' : 'galleryMissing']: event.target.checked, imagePage: null })
          } />
          {mode === 'images' ? 'Images' : 'Galleries'} missing performers
        </label>
      </div>

      {galleryId && (
        <div className="stash-image-library-gallery-heading">
          <button type="button" onClick={returnToGalleries}>&larr; All galleries</button>
          {galleryError ? (
            <div role="alert"><p>{galleryError}</p><button type="button" onClick={() => setGalleryRetry(value => value + 1)}>Retry gallery</button></div>
          ) : gallery?.id === galleryId ? (
            <>
              <h3>{displayTitle(gallery, 'galleries')}</h3>
              {stashLink('galleries', gallery.id) && <a href={stashLink('galleries', gallery.id)} target="_blank" rel="noopener noreferrer">Open gallery in Stash</a>}
              <div className="stash-image-library-gallery-paths"><FilePaths item={gallery} mode="galleries" /></div>
              <GalleryPerformerParser key={gallery.id} galleryId={gallery.id} onApplied={() => { updateParams({ imagePage: null }, { replace: true }); setRetry(value => value + 1); }} />
            </>
          ) : <p role="status">Loading gallery...</p>}
        </div>
      )}
      {loading ? <p role="status">Loading {mode}...</p> : error ? (
        <div role="alert"><p>{error}</p><button type="button" onClick={() => setRetry(value => value + 1)}>Retry</button></div>
      ) : (
        <>
          {data.items.length === 0 ? <p>No {mode} found.</p> : (
            <div className="stash-image-library-grid">
              {data.items.map(item => {
                const title = displayTitle(item, mode);
                const thumbnail = mode === 'images' ? item.thumbnail : item.cover;
                const previewUrl = thumbnail ? proxyUrl(thumbnail) : mode === 'images' ? imageUrl(item.id) : null;
                const thumbnailContent = (
                  <div className="stash-image-library-thumbnail">
                    {previewUrl ? <img src={previewUrl} alt="" loading="lazy" /> : <span>No preview</span>}
                  </div>
                );
                return (
                  <article className="stash-image-library-card" key={item.id}>
                    {mode === 'images' ? (
                      <a className="stash-image-library-card-open" href={imageUrl(item.id)} target="_blank" rel="noopener noreferrer" aria-label={`Open ${title} image`}>
                        {thumbnailContent}
                        <strong>{title}</strong>
                      </a>
                    ) : (
                      <button type="button" className="stash-image-library-card-open" aria-label={`Open ${title} gallery`} onClick={() => openGallery(item)}>
                        {thumbnailContent}
                        <strong>{title}</strong>
                      </button>
                    )}
                    <div className="stash-image-library-caption">
                      <ImageLibraryPerformers performers={item.performers} />
                      <span>{mode === 'images'
                        ? `${item.galleryCount} ${item.galleryCount === 1 ? 'gallery' : 'galleries'}`
                        : `${item.imageCount} ${item.imageCount === 1 ? 'image' : 'images'}`}</span>
                      {mode === 'images' && <FilePaths item={item} mode={mode} showPaths={!galleryId} />}
                      {stashLink(mode, item.id) && (
                        <a href={stashLink(mode, item.id)} target="_blank" rel="noopener noreferrer">
                          Open {mode === 'images' ? 'image' : 'gallery'} in Stash
                        </a>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
          {(data.total > 0 || page > 1) && (
            <nav className="stash-image-library-pagination" aria-label={`${mode} pages`}>
              <button type="button" disabled={page <= 1} onClick={() => updateParams({ imagePage: page - 1 })}>&larr; Previous</button>
              <span>Page {page} of {totalPages} ({data.total.toLocaleString()} {mode})</span>
              <button type="button" disabled={page >= totalPages} onClick={() => updateParams({ imagePage: page + 1 })}>Next &rarr;</button>
            </nav>
          )}
        </>
      )}
    </section>
  );
}
