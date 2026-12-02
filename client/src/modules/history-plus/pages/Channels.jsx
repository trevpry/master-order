import React, { useState, useEffect, useRef } from 'react';
import { historyPlusApi } from '../services/historyPlusApi';
import { LoadingSpinner } from '../components/LoadingSpinner';
import { useChannelScraping } from '../components/ChannelScrapingContext';
import ChannelPlaylistsModal from '../components/ChannelPlaylistsModal';
import './Channels.css';

const selectedPlaylistCount = (channel) => {
  try {
    const parsed = JSON.parse(channel.selectedPlaylists || '[]');
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
};

const Channels = () => {
  const [channels, setChannels] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [editingChannel, setEditingChannel] = useState(null);
  const [formData, setFormData] = useState({
    name: '',
    description: '',
    channelUrl: '',
    handle: '',
    subscriberCount: '',
    verified: false
  });
  const { progress: scrapingProgress, scrapingAll, revision, scrapeOne, scrapeAll } = useChannelScraping();
  const lastRevision = useRef(revision);
  const [updatingChannels, setUpdatingChannels] = useState({});
  const [playlistChannel, setPlaylistChannel] = useState(null);

  useEffect(() => {
    fetchChannels();
  }, []);

  useEffect(() => {
    if (lastRevision.current !== revision) {
      lastRevision.current = revision;
      fetchChannels(false);
    }
  }, [revision]);

  const fetchChannels = async (showLoading = true) => {
    try {
      if (showLoading) setLoading(true);
      const response = await historyPlusApi.getAllChannels();
      setChannels(response.data || response);
      setError(null);
    } catch (err) {
      console.error('Failed to fetch channels:', err);
      if (showLoading) setError(err.message);
      else alert('Failed to refresh channels: ' + err.message);
    } finally {
      if (showLoading) setLoading(false);
    }
  };

  const handleCreateChannel = async (e) => {
    e.preventDefault();
    try {
      const response = await historyPlusApi.createChannel(formData);
      const newChannel = response.data || response;
      setChannels(prev => [newChannel, ...prev]);
      setShowCreateForm(false);
      resetForm();
    } catch (err) {
      console.error('Failed to create channel:', err);
      alert('Failed to create channel: ' + err.message);
    }
  };

  const handleUpdateChannel = async (e) => {
    e.preventDefault();
    try {
      const response = await historyPlusApi.updateChannel(editingChannel.id, formData);
      const updatedChannel = response.data || response;
      setChannels(prev => prev.map(channel =>
        channel.id === updatedChannel.id ? updatedChannel : channel
      ));
      setEditingChannel(null);
      resetForm();
    } catch (err) {
      console.error('Failed to update channel:', err);
      alert('Failed to update channel: ' + err.message);
    }
  };

  const handleDeleteChannel = async (channelId) => {
    if (!window.confirm('Are you sure you want to delete this channel? This will remove the channel association from all videos.')) {
      return;
    }

    try {
      await historyPlusApi.deleteChannel(channelId);
      setChannels(prev => prev.filter(channel => channel.id !== channelId));
    } catch (err) {
      console.error('Failed to delete channel:', err);
      alert('Failed to delete channel. Please try again.');
    }
  };

  const startEdit = (channel) => {
    setEditingChannel(channel);
    setShowCreateForm(false);
    setFormData({
      name: channel.name || '',
      description: channel.description || '',
      channelUrl: channel.channelUrl || '',
      handle: channel.handle || '',
      subscriberCount: channel.subscriberCount || '',
      verified: channel.verified || false
    });
  };

  const cancelEdit = () => {
    setEditingChannel(null);
    setShowCreateForm(false);
    resetForm();
  };

  const resetForm = () => {
    setFormData({
      name: '',
      description: '',
      channelUrl: '',
      handle: '',
      subscriberCount: '',
      verified: false
    });
  };

  const handleToggleScraping = async (channel) => {
    setUpdatingChannels(prev => ({ ...prev, [channel.id]: true }));
    try {
      const response = await historyPlusApi.updateChannel(channel.id, {
        scrapeEnabled: !channel.scrapeEnabled
      });
      const updatedChannel = response.data || response;
      setChannels(prev => prev.map(item => item.id === channel.id ? updatedChannel : item));
    } catch (err) {
      console.error('Failed to update channel scraping:', err);
      alert('Failed to update channel scraping: ' + err.message);
    } finally {
      setUpdatingChannels(prev => ({ ...prev, [channel.id]: false }));
    }
  };

  const handleInputChange = (e) => {
    const { name, value, type, checked } = e.target;
    setFormData(prev => ({
      ...prev,
      [name]: type === 'checkbox' ? checked : value
    }));
  };

  if (loading) {
    return <LoadingSpinner message="Loading channels..." />;
  }

  if (error) {
    return (
      <div className="channels-container">
        <div className="error-message">
          <strong>Error!</strong>
          <span> {error}</span>
        </div>
      </div>
    );
  }

  const anyScraping = Object.values(scrapingProgress).some(progress => progress.isRunning);
  const anyUpdating = Object.values(updatingChannels).some(Boolean);

  return (
    <div className="channels-container">
      <div className="channels-header">
        <h1 className="channels-title">Channel Management</h1>
        
        {/* Stats */}
        <div className="channels-stats">
          <div className="stat-card">
            <h3>Total Channels</h3>
            <p className="stat-number">{channels.length}</p>
          </div>
        </div>

        {/* Add Channel Button */}
        <div className="channels-actions">
          <button
            className="btn btn-primary"
            onClick={() => {
              setShowCreateForm(true);
              setEditingChannel(null);
              resetForm();
            }}
          >
            + Add Channel
          </button>
          <button
            className="btn btn-primary"
            onClick={() => scrapeAll(channels)}
            disabled={scrapingAll || anyScraping || anyUpdating || !!editingChannel || !channels.some(channel => channel.scrapeEnabled)}
          >
            {scrapingAll ? 'Scraping All...' : 'Scrape All'}
          </button>
        </div>
      </div>

      {/* Create/Edit Form */}
      {(showCreateForm || editingChannel) && (
        <div className="channel-form-container">
          <div className="channel-form">
            <h2 className="form-title">
              {editingChannel ? 'Edit Channel' : 'Create New Channel'}
            </h2>
            
            <form onSubmit={editingChannel ? handleUpdateChannel : handleCreateChannel}>
              <div className="form-grid">
                <div className="form-group">
                  <label htmlFor="name">Channel Name *</label>
                  <input
                    type="text"
                    id="name"
                    name="name"
                    value={formData.name}
                    onChange={handleInputChange}
                    required
                    placeholder="Enter channel name"
                  />
                </div>

                <div className="form-group">
                  <label htmlFor="channelUrl">Channel URL</label>
                  <input
                    type="url"
                    id="channelUrl"
                    name="channelUrl"
                    value={formData.channelUrl}
                    onChange={handleInputChange}
                    placeholder="https://www.youtube.com/channel/..."
                  />
                </div>

                <div className="form-group">
                  <label htmlFor="handle">Handle (@username)</label>
                  <input
                    type="text"
                    id="handle"
                    name="handle"
                    value={formData.handle}
                    onChange={handleInputChange}
                    placeholder="@channelhandle"
                  />
                </div>

                <div className="form-group">
                  <label htmlFor="subscriberCount">Subscriber Count</label>
                  <input
                    type="text"
                    id="subscriberCount"
                    name="subscriberCount"
                    value={formData.subscriberCount}
                    onChange={handleInputChange}
                    placeholder="1.5M subscribers"
                  />
                </div>

                <div className="form-group checkbox-group">
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      name="verified"
                      checked={formData.verified}
                      onChange={handleInputChange}
                    />
                    Verified Channel
                  </label>
                </div>

                <div className="form-group full-width">
                  <label htmlFor="description">Description</label>
                  <textarea
                    id="description"
                    name="description"
                    value={formData.description}
                    onChange={handleInputChange}
                    rows={3}
                    placeholder="Channel description (optional)"
                  />
                </div>
              </div>

              <div className="form-actions">
                <button type="submit" className="btn btn-primary">
                  {editingChannel ? 'Update Channel' : 'Create Channel'}
                </button>
                <button type="button" className="btn btn-secondary" onClick={cancelEdit}>
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Channels List */}
      {channels.length === 0 ? (
        <div className="empty-state">
          <p>No channels found.</p>
        </div>
      ) : (
        <div className="channels-list">
          {channels.map((channel) => (
            <div key={channel.id} className="channel-card">
              <div className="channel-info">
                <div className="channel-header">
                  <h3 className="channel-name">
                    {channel.name}
                    {channel.verified && <span className="verified-badge">✓</span>}
                  </h3>
                  {channel.handle && (
                    <span className="channel-handle">{channel.handle}</span>
                  )}
                </div>
                
                {channel.channelUrl && (
                  <p className="channel-url">
                    <a 
                      href={channel.channelUrl} 
                      target="_blank" 
                      rel="noopener noreferrer"
                    >
                      {channel.channelUrl}
                    </a>
                  </p>
                )}
                
                {channel.description && (
                  <p className="channel-description">{channel.description}</p>
                )}
                
                <div className="channel-meta">
                  {channel.subscriberCount && (
                    <span className="meta-item">
                      👥 {channel.subscriberCount}
                    </span>
                  )}
                  <span className="meta-item">
                    🎥 {channel.videos?.length || 0} videos
                  </span>
                  <span className="meta-item">
                    📅 Created: {new Date(channel.createdAt).toLocaleDateString()}
                  </span>
                  <span className="meta-item">
                    📋 {selectedPlaylistCount(channel) ? `${selectedPlaylistCount(channel)} playlist(s) selected` : 'All videos'}
                  </span>
                </div>
              </div>

              {/* Scraping Progress */}
              {scrapingProgress[channel.id] && (
                <div className="scraping-progress">
                  <div className={`progress-indicator ${scrapingProgress[channel.id].stage}`}>
                    <div className="progress-header">
                      <span className="progress-stage">
                        {scrapingProgress[channel.id].stage === 'initializing' && '🔧 Initializing'}
                        {scrapingProgress[channel.id].stage === 'launching' && '🚀 Launching Browser'}
                        {scrapingProgress[channel.id].stage === 'navigating' && '🌍 Loading Page'}
                        {scrapingProgress[channel.id].stage === 'scrolling' && '📜 Scrolling'}
                        {scrapingProgress[channel.id].stage === 'extracting' && '🔍 Extracting URLs'}
                        {scrapingProgress[channel.id].stage === 'processing' && '⚙️ Processing Videos'}
                        {scrapingProgress[channel.id].stage === 'completed' && '✅ Completed'}
                        {scrapingProgress[channel.id].stage === 'error' && '❌ Error'}
                      </span>
                      {scrapingProgress[channel.id].isRunning && (
                        <div className="spinner"></div>
                      )}
                    </div>
                    <div className="progress-message">
                      {scrapingProgress[channel.id].message}
                    </div>
                    {scrapingProgress[channel.id].videosFound > 0 && (
                      <div className="progress-stats">
                        Found: {scrapingProgress[channel.id].videosFound} | 
                        Processed: {scrapingProgress[channel.id].videosProcessed || 0} | 
                        Added: {scrapingProgress[channel.id].videosAdded || 0} | 
                        Skipped: {scrapingProgress[channel.id].videosSkipped || 0}
                      </div>
                    )}
                  </div>
                </div>
              )}

              <div className="channel-actions">
                <label className="channel-scrape-toggle">
                  <input
                    type="checkbox"
                    checked={channel.scrapeEnabled}
                    onChange={() => handleToggleScraping(channel)}
                    disabled={scrapingAll || scrapingProgress[channel.id]?.isRunning || updatingChannels[channel.id] || editingChannel?.id === channel.id}
                    aria-label={`Enable scraping for ${channel.name}`}
                  />
                  Scraping enabled
                </label>
                <button
                  className="btn btn-outline"
                  onClick={() => startEdit(channel)}
                  disabled={scrapingAll || scrapingProgress[channel.id]?.isRunning || updatingChannels[channel.id] || editingChannel?.id === channel.id}
                >
                  Edit
                </button>
                <button
                  className="btn btn-outline"
                  onClick={() => setPlaylistChannel(channel)}
                  disabled={scrapingAll || scrapingProgress[channel.id]?.isRunning || updatingChannels[channel.id] || !channel.channelUrl}
                  title="Choose which playlists to scrape from this channel"
                >
                  Playlists
                </button>
                <button
                  className="btn btn-outline btn-primary"
                  onClick={() => scrapeOne(channel)}
                  disabled={scrapingAll || scrapingProgress[channel.id]?.isRunning || updatingChannels[channel.id] || editingChannel?.id === channel.id || !channel.scrapeEnabled || !channel.channelUrl}
                  title={!channel.scrapeEnabled ? 'Enable scraping for this channel first' : !channel.channelUrl ? 'Channel URL required for scraping' : selectedPlaylistCount(channel) ? 'Scrape videos from the selected playlists' : 'Scrape all videos from this channel'}
                >
                  {scrapingProgress[channel.id]?.isRunning ? '🔄 Scraping...' : '🕷️ Scrape Videos'}
                </button>
                <button
                  className="btn btn-outline btn-danger"
                  onClick={() => handleDeleteChannel(channel.id)}
                  disabled={scrapingAll || scrapingProgress[channel.id]?.isRunning || updatingChannels[channel.id]}
                >
                  Delete
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {playlistChannel && (
        <ChannelPlaylistsModal
          channel={playlistChannel}
          onClose={() => setPlaylistChannel(null)}
          onSaved={(updatedChannel) => {
            setChannels(prev => prev.map(item => item.id === updatedChannel.id ? updatedChannel : item));
            setPlaylistChannel(null);
          }}
        />
      )}
    </div>
  );
};

export default Channels;