import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import config from '../../../../config';

const imageUrl = (id, thumbnail) => thumbnail
  ? `${config.apiBaseUrl}/api/stash/image-proxy/${encodeURIComponent(thumbnail)}`
  : `${config.apiBaseUrl}/api/stash/image-proxy/image/${encodeURIComponent(id)}/image`;

export default function PerformerImageGallery() {
  const { id } = useParams();
  const [params, setParams] = useSearchParams();
  const requestedPage = Number(params.get('page') || 1);
  const page = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [selectedImage, setSelectedImage] = useState(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setSelectedImage(null);
    (async () => {
      try {
        const response = await fetch(`${config.apiBaseUrl}/api/stash/performers/${encodeURIComponent(id)}/images?page=${page}`, {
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
  }, [id, page, retry]);

  const totalPages = Math.max(1, Math.ceil((data?.total || 0) / (data?.perPage || 40)));
  return (
    <div className="page-container">
      <Link to={`/media/stash/performers/${encodeURIComponent(id)}`}>Back to performer</Link>
      <h1>{data?.performer.name || 'Performer'} image gallery</h1>
      {loading ? <p>Loading images...</p> : error ? (
        <div role="alert">{error} <button type="button" onClick={() => setRetry(value => value + 1)}>Retry</button></div>
      ) : (
        <>
          <p>{data?.total || 0} images tagged with this performer</p>
          {data?.images.length === 0 && <p>No images tagged with this performer yet.</p>}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: '16px' }}>
            {data?.images.map(image => (
              <button type="button" key={image.id} onClick={() => setSelectedImage(image)}
                style={{ padding: '8px', cursor: 'pointer' }}>
                <img src={imageUrl(image.id, image.paths?.thumbnail)} alt={image.title || 'Performer image'} loading="lazy"
                  style={{ width: '100%', height: '240px', objectFit: 'contain' }} />
                {image.title && <div>{image.title}</div>}
              </button>
            ))}
          </div>
          <div style={{ display: 'flex', gap: '16px', marginTop: '16px', alignItems: 'center' }}>
            <button type="button" disabled={page <= 1} onClick={() => setParams({ page: String(page - 1) })}>Previous</button>
            <span>Page {page} of {totalPages}</span>
            <button type="button" disabled={page >= totalPages} onClick={() => setParams({ page: String(page + 1) })}>Next</button>
          </div>
        </>
      )}
      {selectedImage && (
        <div role="dialog" aria-modal="true" aria-label="Performer image" className="modal-overlay" onClick={() => setSelectedImage(null)}>
          <div className="modal-content" onClick={event => event.stopPropagation()}>
            <button type="button" onClick={() => setSelectedImage(null)}>Close</button>
            <img src={imageUrl(selectedImage.id)} alt={selectedImage.title || 'Performer image'}
              style={{ maxWidth: '100%', maxHeight: '80vh', objectFit: 'contain' }} />
          </div>
        </div>
      )}
    </div>
  );
}
