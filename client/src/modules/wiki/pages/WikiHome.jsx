import React, { useState, useEffect, useCallback } from 'react';
import WikiSidebar from '../components/WikiSidebar';
import WikiPageViewer from '../components/WikiPageViewer';
import WikiLog from '../components/WikiLog';
import WikiSettings from '../components/WikiSettings';

const WikiHome = () => {
  const [pages, setPages] = useState([]);
  const [activeSlug, setActiveSlug] = useState(null);
  const [activePage, setActivePage] = useState(null);
  const [activeView, setActiveView] = useState('wiki'); // 'wiki' | 'log' | 'settings'
  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [filters, setFilters] = useState({ type: '', category: '', search: '' });

  useEffect(() => {
    fetchPages();
    fetchStats();
  }, []);

  useEffect(() => {
    fetchPages();
  }, [filters]);

  useEffect(() => {
    if (activeSlug) {
      fetchPage(activeSlug);
    } else {
      setActivePage(null);
    }
  }, [activeSlug]);

  const fetchPages = async () => {
    try {
      const params = new URLSearchParams();
      if (filters.type) params.set('type', filters.type);
      if (filters.category) params.set('category', filters.category);
      if (filters.search) params.set('search', filters.search);
      const res = await fetch(`/api/wiki/pages?${params}`);
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error || 'Could not load wiki pages');
      setPages(json.data);
    } catch (err) {
      console.error('Failed to fetch wiki pages:', err);
      setError(`Could not load wiki pages: ${err.message}`);
    }
  };

  const fetchPage = async (slug) => {
    try {
      const res = await fetch(`/api/wiki/pages/${slug}`);
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error || 'Could not load wiki page');
      setActivePage(json.data);
    } catch (err) {
      console.error('Failed to fetch wiki page:', err);
      setError(`Could not load wiki page: ${err.message}`);
    }
  };

  const fetchStats = async () => {
    try {
      const res = await fetch('/api/wiki/stats');
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error || 'Could not load wiki statistics');
      setStats(json.data);
    } catch (err) {
      console.error('Failed to fetch wiki stats:', err);
      setError(`Could not load wiki statistics: ${err.message}`);
    }
  };

  const handleIngestAll = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/wiki/ingest/all', { method: 'POST' });
      const json = await res.json();
      if (json.success) {
        await fetchPages();
        await fetchStats();
        alert(`Ingested ${json.data.processed} notes into ${json.data.pages.length} wiki pages`);
      }
    } catch (err) {
      console.error('Ingest failed:', err);
      alert('Ingest failed — is Ollama running?');
    } finally {
      setLoading(false);
    }
  };

  const handleBackfillChat = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/wiki/backfill-chat?batchSize=0', { method: 'POST' });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json?.error || json?.message || 'Chat backfill request failed');
      }

      await fetchPages();
      await fetchStats();

      const data = json.data || {};
      alert(
        `Chat backfill complete\n\n` +
        `• Pending user messages: ${data.total ?? 0}\n` +
        `• Processed pairs: ${data.processed ?? 0}\n` +
        `• Failed extractions: ${data.failed ?? 0}\n` +
        `• Missing assistant pair: ${data.skippedNoAssistant ?? 0}` +
        (data.disabled ? '\n• Chat extraction is disabled' : '')
      );
    } catch (err) {
      console.error('Backfill failed:', err);
      alert(`Chat backfill failed: ${err.message}`);
    } finally {
      setLoading(false);
    }
  };

  const handleLint = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/wiki/lint?fix=1', { method: 'POST' });
      const json = await res.json();
      if (json.success) {
        const { issues, totalPages } = json.data;
        alert(
          `Lint complete\n\n` +
          `• Pages scanned: ${totalPages}\n` +
          `• Issues found: ${issues.length}`
        );
        await fetchStats();
      }
    } catch (err) {
      console.error('Lint failed:', err);
    } finally {
      setLoading(false);
    }
  };

  const handleDeletePage = async (slug) => {
    if (!confirm(`Delete wiki page "${slug}"?`)) return;
    try {
      const res = await fetch(`/api/wiki/pages/${slug}`, { method: 'DELETE' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setActiveSlug(null);
      await fetchPages();
      await fetchStats();
    } catch (err) {
      console.error('Delete failed:', err);
      setError(`Could not delete wiki page: ${err.message}`);
    }
  };

  const handleWikiLinkClick = useCallback((slug) => {
    setActiveSlug(slug);
    setActiveView('wiki');
  }, []);

  return (
    <div className="flex h-[calc(100vh-4rem)] bg-gray-950">
      {/* Sidebar */}
      <WikiSidebar
        pages={pages}
        activeSlug={activeSlug}
        onSelectPage={slug => { setActiveSlug(slug); setActiveView('wiki'); setError(''); }}
        activeView={activeView}
        onViewChange={setActiveView}
        stats={stats}
        filters={filters}
        onFiltersChange={setFilters}
      />

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto">
        {error && (
          <div role="alert" className="m-4 rounded border border-red-800 bg-red-950 p-3 text-sm text-red-200">
            {error}
            <button onClick={() => setError('')} className="ml-3 underline">Dismiss</button>
          </div>
        )}
        {activeView === 'wiki' && (
          activePage ? (
            <WikiPageViewer
              page={activePage}
              onWikiLinkClick={handleWikiLinkClick}
              onDelete={() => handleDeletePage(activePage.slug)}
            />
          ) : (
            <div className="flex flex-col items-center justify-center h-full text-gray-400 p-8">
              <div className="text-6xl mb-4">📚</div>
              <h2 className="text-2xl font-bold mb-2">Knowledge Wiki</h2>
              <p className="text-center max-w-md mb-6">
                Completed chats are processed in the background into shared wiki pages. Relevant pages can be referenced in later chats. AI-generated knowledge may be inaccurate; review or delete pages as needed.
              </p>
              {stats && (
                <div className="grid grid-cols-3 gap-4 mb-6">
                  <div className="bg-gray-900 rounded-lg p-4 text-center">
                    <div className="text-2xl font-bold text-blue-400">{stats.totalPages}</div>
                    <div className="text-sm text-gray-500">Pages</div>
                  </div>
                  <div className="bg-gray-900 rounded-lg p-4 text-center">
                    <div className="text-2xl font-bold text-green-400">{stats.recentActivity}</div>
                    <div className="text-sm text-gray-500">Recent Updates</div>
                  </div>
                  <div className="bg-gray-900 rounded-lg p-4 text-center">
                    <div className="text-2xl font-bold text-purple-400">
                      {stats.chatExtractionEnabled ? 'On' : 'Off'}
                    </div>
                    <div className="text-sm text-gray-500">Chat Extract</div>
                  </div>
                </div>
              )}
              <div className="flex gap-3">
                <button
                  onClick={handleIngestAll}
                  disabled={loading}
                  className="px-4 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg text-white text-sm"
                >
                  {loading ? 'Processing...' : 'Seed Wiki from Notes'}
                </button>
                <button
                  onClick={handleBackfillChat}
                  disabled={loading}
                  className="px-4 py-2 bg-purple-600 hover:bg-purple-700 disabled:opacity-50 rounded-lg text-white text-sm"
                >
                  {loading ? 'Processing...' : 'Backfill from Chat'}
                </button>
                <button
                  onClick={handleLint}
                  disabled={loading}
                  className="px-4 py-2 bg-gray-700 hover:bg-gray-600 disabled:opacity-50 rounded-lg text-white text-sm"
                >
                  Lint Wiki
                </button>
              </div>
            </div>
          )
        )}

        {activeView === 'log' && <WikiLog />}
        {activeView === 'settings' && (
          <WikiSettings onSettingsChanged={() => fetchStats()} />
        )}
      </div>
    </div>
  );
};

export default WikiHome;
