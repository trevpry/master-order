import React, { useEffect, useRef, useState } from 'react';
import './VideoAiReviewQueue.css';

const API = '/api/history-plus/ai/video-reviews';

export default function VideoAiReviewQueue() {
  const [reviews, setReviews] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const deferred = useRef(new Set());
  const requestId = useRef(0);

  const loadReviews = async () => {
    const request = ++requestId.current;
    try {
      const response = await fetch(API);
      if (!response.ok) throw new Error(`Could not load AI reviews (${response.status})`);
      const result = await response.json();
      if (request === requestId.current) {
        setReviews(result.data);
        setError('');
      }
    } catch (err) {
      if (request === requestId.current) {
        console.error('Failed to load video AI reviews:', err);
        setError(err.message);
      }
    }
  };

  useEffect(() => {
    const requestCounter = requestId;
    loadReviews();
    const timer = setInterval(loadReviews, 5000);
    return () => {
      clearInterval(timer);
      requestCounter.current++;
    };
  }, []);

  useEffect(() => {
    if (selectedId !== null) return;
    const next = reviews.find(review => ['ready', 'failed'].includes(review.status) && !deferred.current.has(review.id));
    if (next) setSelectedId(next.id);
  }, [reviews, selectedId]);

  const review = reviews.find(item => item.id === selectedId);
  const actionable = reviews.filter(item => ['ready', 'failed'].includes(item.status));
  const processing = reviews.length - actionable.length;

  const close = () => {
    if (selectedId !== null) deferred.current.add(selectedId);
    setSelectedId(null);
  };

  const act = async (action) => {
    if (!review || busy) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(`${API}/${review.id}/${action}`, { method: 'POST' });
      if (!response.ok) {
        const body = await response.json();
        const message = [body.details, body.error, body.message].find(value => typeof value === 'string');
        throw new Error(message || `Request failed (${response.status})`);
      }
      requestId.current++;
      if (action === 'retry') deferred.current.delete(review.id);
      else deferred.current.add(review.id);
      setReviews(prev => prev.filter(item => item.id !== review.id));
      setSelectedId(null);
      if (action === 'confirm') window.dispatchEvent(new Event('history-video-ai-review-applied'));
      await loadReviews();
    } catch (err) {
      console.error('Video AI review action failed:', err);
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {(reviews.length > 0 || error) && (
        <aside className="video-ai-review-indicator">
          {processing > 0 && <span>Analyzing videos: {processing}</span>}
          {actionable.length > 0 && (
            <button type="button" onClick={() => setSelectedId(actionable[0].id)}>
              Review AI suggestions ({actionable.length})
            </button>
          )}
          {error && <span role="alert">{error}</span>}
        </aside>
      )}
      {review && (
        <div className="video-ai-review-backdrop">
          <section className="video-ai-review-dialog" role="dialog" aria-modal="true" aria-labelledby="video-ai-review-title" onKeyDown={event => {
            if (event.key === 'Escape' && !busy) close();
          }}>
            <h2 id="video-ai-review-title">Review video event suggestion</h2>
            <p><strong>Video:</strong> <a href={review.video.url} target="_blank" rel="noopener noreferrer">{review.video.title || review.video.url}</a></p>
            {review.status === 'failed' ? (
              <p role="alert">Analysis failed: {review.error}</p>
            ) : (
              <>
                <p><strong>Earliest historical date:</strong> {review.earliestDate}</p>
                <p><strong>Reasoning:</strong> {review.suggestion?.reasoning}</p>
                {review.suggestion?.action === 'ASSIGN_TO_EXISTING' && review.suggestion.existingEvent && (
                  <p><strong>Assign to:</strong> {review.suggestion.existingEvent.title} ({review.suggestion.existingEvent.startDate} – {review.suggestion.existingEvent.endDate || 'no end date'}; {review.suggestion.existingEvent.category})</p>
                )}
                {review.suggestion?.action === 'CREATE_NEW_EVENT' && review.suggestion.newEventSuggestion && (
                  <div>
                    <p><strong>Create event:</strong> {review.suggestion.newEventSuggestion.title}</p>
                    <p><strong>Dates:</strong> {review.suggestion.newEventSuggestion.startDate} – {review.suggestion.newEventSuggestion.endDate || 'no end date'}</p>
                    <p><strong>Category:</strong> {review.suggestion.newEventSuggestion.category}{review.suggestion.newCategorySuggestion ? ' (new category)' : ''}</p>
                    <p>{review.suggestion.newEventSuggestion.details}</p>
                    {review.suggestion.newCategorySuggestion && <p><strong>New category description:</strong> {review.suggestion.newCategorySuggestion.description}</p>}
                  </div>
                )}
                {review.suggestion?.action === 'UNCERTAIN' && <p>No confident suggestion; assign this video manually.</p>}
                {review.video.eventId !== review.initialEventId ? (
                  <p>This video&apos;s assignment changed since analysis was queued. The suggestion cannot be applied.</p>
                ) : review.video.eventId && (
                  <p>Confirming will replace the current assignment: <strong>{review.video.event?.title || 'existing event'}</strong>.</p>
                )}
              </>
            )}
            {error && <p role="alert">{error}</p>}
            <div className="video-ai-review-actions">
              <button type="button" autoFocus disabled={busy} onClick={close}>Later</button>
              <button type="button" disabled={busy} onClick={() => act('dismiss')}>Dismiss</button>
              {review.status === 'failed' && <button type="button" disabled={busy} onClick={() => act('retry')}>Retry</button>}
              {review.status === 'ready' && review.video.eventId === review.initialEventId && ['ASSIGN_TO_EXISTING', 'CREATE_NEW_EVENT'].includes(review.suggestion?.action) && (
                <button type="button" disabled={busy} onClick={() => act('confirm')}>Confirm and apply</button>
              )}
            </div>
          </section>
        </div>
      )}
    </>
  );
}
