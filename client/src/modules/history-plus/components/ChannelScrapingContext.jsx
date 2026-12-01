import React, { createContext, useContext, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { historyPlusApi } from '../services/historyPlusApi';
import './ChannelScrapingStatus.css';

const ChannelScrapingContext = createContext(null);

export function ChannelScrapingProvider({ children }) {
  const [progress, setProgress] = useState({});
  const [scrapingAll, setScrapingAll] = useState(false);
  const [revision, setRevision] = useState(0);
  const activeChannels = useRef(new Set());
  const bulkRunning = useRef(false);

  const scrapeChannel = async (channel) => {
    activeChannels.current.add(channel.id);
    setProgress(prev => ({
      ...prev,
      [channel.id]: {
        name: channel.name,
        isRunning: true,
        stage: 'initializing',
        message: 'Scraping channel videos...'
      }
    }));

    try {
      if (!channel.channelUrl) throw new Error('Channel URL is required for scraping');
      const result = await historyPlusApi.scrapeChannelVideos(channel.channelUrl, channel.id);
      setProgress(prev => ({
        ...prev,
        [channel.id]: {
          ...result.data,
          name: channel.name,
          isRunning: false,
          stage: 'completed',
          message: `Completed: ${result.data.videosAdded} added, ${result.data.videosSkipped} skipped${result.data.errors ? `, ${result.data.errors} errors` : ''}`
        }
      }));
    } catch (error) {
      console.error(`Scraping ${channel.name} failed:`, error);
      setProgress(prev => ({
        ...prev,
        [channel.id]: {
          name: channel.name,
          isRunning: false,
          stage: 'error',
          message: `Failed: ${error.message}`
        }
      }));
    } finally {
      activeChannels.current.delete(channel.id);
    }
  };

  const scrapeOne = async (channel) => {
    if (bulkRunning.current || activeChannels.current.has(channel.id)) return;
    await scrapeChannel(channel);
    setRevision(prev => prev + 1);
  };

  const scrapeAll = async (channels) => {
    if (bulkRunning.current || activeChannels.current.size > 0) return;
    bulkRunning.current = true;
    setScrapingAll(true);
    try {
      for (const channel of channels.filter(item => item.scrapeEnabled)) {
        await scrapeChannel(channel);
      }
    } finally {
      bulkRunning.current = false;
      setScrapingAll(false);
      setRevision(prev => prev + 1);
    }
  };

  const entries = Object.entries(progress);
  const running = scrapingAll || entries.some(([, item]) => item.isRunning);

  return (
    <ChannelScrapingContext.Provider value={{ progress, scrapingAll, revision, scrapeOne, scrapeAll }}>
      {children}
      {entries.length > 0 && (
        <aside className="channel-scraping-status" aria-label="Channel scraping status" aria-live="polite">
          <div className="channel-scraping-status-header">
            <strong>{running ? 'Channel scraping in progress' : 'Channel scraping results'}</strong>
            {!running && (
              <button type="button" onClick={() => setProgress({})} aria-label="Dismiss channel scraping results">
                &times;
              </button>
            )}
          </div>
          {scrapingAll && <div>Scraping enabled channels sequentially</div>}
          {entries.map(([id, item]) => (
            <div key={id}>{item.name}: {item.message}</div>
          ))}
          <Link to="/history-plus/channels">View channels</Link>
        </aside>
      )}
    </ChannelScrapingContext.Provider>
  );
}

export function useChannelScraping() {
  return useContext(ChannelScrapingContext);
}
