import React, { useState } from 'react';
import Button from '../../../../../../shared/components/Button';

const WebVideoFormModal = ({
  show,
  editingItem,
  webVideoFormData,
  setWebVideoFormData,
  onClose,
  onSubmit,
  onImportPlaylist
}) => {
  const [mode, setMode] = useState('video');
  const [playlistUrl, setPlaylistUrl] = useState('');
  const [importing, setImporting] = useState(false);
  if (!show) return null;
  const isPlaylist = !editingItem && mode === 'playlist';

  const handleFormSubmit = async (e) => {
    e.preventDefault();
    if (importing) return;
    if (!isPlaylist) {
      onSubmit();
      return;
    }
    setImporting(true);
    try {
      if (await onImportPlaylist(playlistUrl.trim())) {
        setMode('video');
        setPlaylistUrl('');
      }
    } finally {
      setImporting(false);
    }
  };

  const handleClose = () => {
    setWebVideoFormData({ title: '', url: '', description: '' });
    setMode('video');
    setPlaylistUrl('');
    onClose();
  };

  return (
    <div className="modal-overlay">
      <div className="modal-content">
        <div className="modal-header">
          <h3>{editingItem ? 'Edit Web Video' : 'Add Web Video'}</h3>
          <Button
            onClick={handleClose}
            className="close-modal"
            disabled={importing}
          >
            ×
          </Button>
        </div>
        
        <form onSubmit={handleFormSubmit} className="webvideo-form">
          {!editingItem && (
            <div className="form-group">
              <label htmlFor="webvideo-mode">Add</label>
              <select id="webvideo-mode" value={mode} disabled={importing} onChange={(e) => setMode(e.target.value)}>
                <option value="video">Single web video</option>
                <option value="playlist">Full YouTube playlist</option>
              </select>
            </div>
          )}
          {isPlaylist ? (
            <div className="form-group">
              <label htmlFor="webvideo-playlist-url">YouTube Playlist URL *</label>
              <input
                type="url"
                id="webvideo-playlist-url"
                value={playlistUrl}
                onChange={(e) => setPlaylistUrl(e.target.value)}
                placeholder="https://www.youtube.com/playlist?list=..."
                disabled={importing}
                required
              />
              <small>Each available playlist entry is added individually in its original order, including repeated videos and videos already in the order. Public and unlisted playlists are supported.</small>
            </div>
          ) : (
            <>
              <div className="form-group">
                <label htmlFor="webvideo-title">Video Title *</label>
                <input
                  type="text"
                  id="webvideo-title"
                  value={webVideoFormData.title}
                  onChange={(e) => setWebVideoFormData(prev => ({ ...prev, title: e.target.value }))}
                  placeholder="Enter video title"
                  required
                />
              </div>

              <div className="form-group">
                <label htmlFor="webvideo-url">Video URL *</label>
                <input
                  type="url"
                  id="webvideo-url"
                  value={webVideoFormData.url}
                  onChange={(e) => setWebVideoFormData(prev => ({ ...prev, url: e.target.value }))}
                  placeholder="https://youtube.com/watch?v=... or any video URL"
                  required
                />
              </div>

              <div className="form-group">
                <label htmlFor="webvideo-description">Description (optional)</label>
                <textarea
                  id="webvideo-description"
                  value={webVideoFormData.description}
                  onChange={(e) => setWebVideoFormData(prev => ({ ...prev, description: e.target.value }))}
                  placeholder="Brief description of the video"
                  rows="3"
                />
              </div>
            </>
          )}
          
          <div className="form-actions">
            <Button type="submit" className="primary" disabled={importing}>
              {importing ? 'Importing playlist...' : isPlaylist ? 'Add Playlist Videos' : editingItem ? 'Update Web Video' : 'Add Web Video'}
            </Button>
            <Button
              type="button"
              onClick={handleClose}
              className="secondary"
              disabled={importing}
            >
              Cancel
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default WebVideoFormModal;
