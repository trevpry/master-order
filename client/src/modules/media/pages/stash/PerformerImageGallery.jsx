import { useEffect, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import config from '../../../../config';
import './PerformerImageGallery.css';

const imageUrl = (id, thumbnail) => thumbnail
  ? `${config.apiBaseUrl}/api/stash/image-proxy/${encodeURIComponent(thumbnail)}`
  : `${config.apiBaseUrl}/api/stash/image-proxy/image/${encodeURIComponent(id)}/image`;

function usePerformerImages(id, page, perPage) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setData(null);
    (async () => {
      try {
        const response = await fetch(`${config.apiBaseUrl}/api/stash/performers/${encodeURIComponent(id)}/images?page=${page}&perPage=${perPage}`, {
          signal: controller.signal
        });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || 'Failed to load performer images');
        setData(result.data);
      } catch (err) {
        if (err.name !== 'AbortError') setError(err.message);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [id, page, perPage, retry]);

  return { data, error, loading, retry: () => setRetry(value => value + 1) };
}

export function PerformerImagePreview({ performerId }) {
  const { data, error, loading, retry } = usePerformerImages(performerId, 1, 6);
  const galleryPath = `/media/stash/performers/${encodeURIComponent(performerId)}/images`;

  return (
    <section className="performer-gallery-preview" aria-label="Performer image gallery">
      <div className="performer-gallery-preview-heading">
        <h2>Photos</h2>
        {data && <span>{data.total.toLocaleString()} images</span>}
      </div>
      {loading ? (
        <div className="performer-gallery-thumbnail-row" role="status" aria-label="Loading gallery preview">
          {Array.from({ length: 6 }, (_, index) => <div key={index} className="performer-gallery-skeleton" />)}
        </div>
      ) : error ? (
        <div className="performer-gallery-message" role="alert">
          <p>{error}</p>
          <button type="button" className="performer-gallery-button" onClick={retry}>Retry</button>
        </div>
      ) : data?.images.length ? (
        <div className="performer-gallery-thumbnail-row">
          {data.images.map((image, index) => (
            <Link key={image.id} to={`${galleryPath}?image=${encodeURIComponent(image.id)}`}
              className="performer-gallery-thumbnail" aria-label={`Open ${image.title || `photo ${index + 1}`} in full gallery`}>
              <img src={imageUrl(image.id, image.paths?.thumbnail)} alt={image.title || `Photo ${index + 1}`} loading="lazy" />
            </Link>
          ))}
        </div>
      ) : <p className="performer-gallery-preview-empty">No tagged images yet. Add photos when scraping this performer.</p>}
      <Link to={galleryPath} className="performer-gallery-button performer-gallery-preview-link">View full gallery <span aria-hidden="true">&rarr;</span></Link>
    </section>
  );
}

export default function PerformerImageGallery() {
  const { id } = useParams();
  const [params, setParams] = useSearchParams();
  const requestedPage = Number(params.get('page') || 1);
  const page = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const { data, error, loading, retry } = usePerformerImages(id, page, 40);
  const selectedImage = !loading && !error ? data?.images.find(image => image.id === params.get('image')) : null;
  const dialogRef = useRef(null);
  const [savingMainImage, setSavingMainImage] = useState(false);
  const [savedMainImage, setSavedMainImage] = useState(null);
  const [mainImageError, setMainImageError] = useState(null);
  const isMainImage = savedMainImage?.performerId === id && savedMainImage?.imageId === selectedImage?.id;

  useEffect(() => {
    if (selectedImage && !dialogRef.current.open) dialogRef.current.showModal();
  }, [selectedImage]);

  const totalPages = Math.max(1, Math.ceil((data?.total || 0) / (data?.perPage || 40)));
  const selectImage = imageId => {
    setMainImageError(null);
    const next = new URLSearchParams(params);
    if (imageId) next.set('image', imageId);
    else next.delete('image');
    setParams(next, { replace: true });
  };
  const setMainImage = async () => {
    if (!selectedImage || savingMainImage) return;
    setSavingMainImage(true);
    setMainImageError(null);
    try {
      const imageResponse = await fetch(imageUrl(selectedImage.id));
      if (!imageResponse.ok) throw new Error(`Failed to load the full-size gallery image (HTTP ${imageResponse.status})`);
      const blob = await imageResponse.blob();
      if (!blob.type.startsWith('image/')) throw new Error('The gallery response was not an image');
      const image = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error || new Error('Failed to read the gallery image'));
        reader.readAsDataURL(blob);
      });
      const response = await fetch(`${config.apiBaseUrl}/api/stash/performers/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image })
      });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.error || 'Failed to set the main image');
      if (!result.data?.performer?.image) throw new Error('Stash did not confirm a main image for this performer');
      setSavedMainImage({ performerId: id, imageId: selectedImage.id });
    } catch (err) {
      setMainImageError(err.message);
    } finally {
      setSavingMainImage(false);
    }
  };
  const selectedIndex = selectedImage ? data.images.indexOf(selectedImage) : -1;
  return (
    <div className="page pad performer-gallery">
      <Link className="performer-gallery-back" to={`/media/stash/performers/${encodeURIComponent(id)}`}>&larr; Back to performer</Link>
      <header className="performer-gallery-header">
        <div>
          <p className="performer-gallery-eyebrow">Performer collection</p>
          <h1>{data?.performer.name || 'Performer'}</h1>
          <p>Every tagged image, together in one gallery.</p>
        </div>
        {data && <div className="performer-gallery-count"><strong>{data.total.toLocaleString()}</strong><span>Tagged images</span></div>}
      </header>
      {loading ? (
        <div className="performer-gallery-grid" role="status" aria-label="Loading performer images">
          {Array.from({ length: 8 }, (_, index) => <div key={index} className="performer-gallery-skeleton" />)}
        </div>
      ) : error ? (
        <div className="performer-gallery-message" role="alert">
          <h2>Unable to load this gallery</h2><p>{error}</p>
          <button type="button" className="performer-gallery-button" onClick={retry}>Try again</button>
        </div>
      ) : (
        <>
          {data?.images.length === 0 && (
            <div className="performer-gallery-message">
              <h2>{data.total ? 'No photos on this page' : 'A collection waiting to happen'}</h2>
              <p>{data.total ? 'Choose a previous page to continue browsing.' : 'Images tagged with this performer in Stash will appear here. Select photos during a scrape to start the collection.'}</p>
            </div>
          )}
          <div className="performer-gallery-grid">
            {data?.images.map((image, index) => (
              <button type="button" key={image.id} onClick={() => selectImage(image.id)}
                className="performer-gallery-card" aria-label={`View ${image.title || `photo ${(page - 1) * 40 + index + 1}`} full size`}>
                <div className="performer-gallery-card-image">
                  <img src={imageUrl(image.id, image.paths?.thumbnail)} alt={image.title || `Photo ${(page - 1) * 40 + index + 1}`} loading="lazy" />
                  <span className="performer-gallery-expand" aria-hidden="true">View photo &nearr;</span>
                </div>
                <div className="performer-gallery-card-caption">{image.title || `Photo ${(page - 1) * 40 + index + 1}`}</div>
              </button>
            ))}
          </div>
          {(data?.total > 0 || page > 1) && <nav className="performer-gallery-pagination" aria-label="Gallery pages">
            <button type="button" className="performer-gallery-button" disabled={page <= 1} onClick={() => setParams({ page: String(page - 1) })}>&larr; Previous</button>
            <span>Page {page} of {totalPages}</span>
            <button type="button" className="performer-gallery-button" disabled={page >= totalPages} onClick={() => setParams({ page: String(page + 1) })}>Next &rarr;</button>
          </nav>}
        </>
      )}
      {selectedImage && (
        <dialog ref={dialogRef} className="performer-gallery-lightbox" aria-label={selectedImage.title || 'Performer image'}
          onCancel={event => { event.preventDefault(); if (!savingMainImage) selectImage(null); }}
          onClick={event => { if (!savingMainImage && event.target === event.currentTarget) selectImage(null); }}>
          <div className="performer-gallery-lightbox-content">
            <div className="performer-gallery-lightbox-toolbar">
              <span>{selectedImage.title || `Photo ${(page - 1) * 40 + selectedIndex + 1}`}</span>
              <div className="performer-gallery-lightbox-actions">
                <button type="button" className="performer-gallery-button"
                  disabled={savingMainImage || isMainImage} onClick={setMainImage}>
                  {savingMainImage ? 'Saving...' : isMainImage ? 'Main image set' : 'Set as main image'}
                </button>
                <button type="button" className="performer-gallery-button" autoFocus disabled={savingMainImage}
                  onClick={() => selectImage(null)}>Close &times;</button>
              </div>
            </div>
            {mainImageError && <p className="performer-gallery-main-image-error" role="alert">{mainImageError}</p>}
            {isMainImage && <p role="status">Main image saved for {data.performer.name}.</p>}
            <img src={imageUrl(selectedImage.id)} alt={selectedImage.title || 'Performer image'} />
            <div className="performer-gallery-lightbox-toolbar">
              <button type="button" className="performer-gallery-button" disabled={savingMainImage || selectedIndex <= 0}
                onClick={() => selectImage(data.images[selectedIndex - 1].id)}>&larr; Previous</button>
              <span>{selectedIndex + 1} / {data.images.length} on this page</span>
              <button type="button" className="performer-gallery-button" disabled={savingMainImage || selectedIndex >= data.images.length - 1}
                onClick={() => selectImage(data.images[selectedIndex + 1].id)}>Next &rarr;</button>
            </div>
          </div>
        </dialog>
      )}
    </div>
  );
}
