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
  const [linting, setLinting] = useState(false);
  const [lintResult, setLintResult] = useState(null);
  const [error, setError] = useState('');
  const [backfillStatus, setBackfillStatus] = useState(null);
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

  useEffect(() => {
    const controller = new AbortController();
    const loadStatus = async () => {
      try {
        const res = await fetch('/api/wiki/backfill-chat/status', { signal: controller.signal });
        const json = await res.json();
        if (!res.ok || !json.success) throw new Error(json.error || 'Could not load backfill status');
        setBackfillStatus(json.data);
      } catch (err) {
        if (err.name !== 'AbortError') setError(`Could not load backfill status: ${err.message}`);
      }
    };
    loadStatus();
    const timer = backfillStatus?.state === 'running' ? setInterval(loadStatus, 2000) : null;
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [backfillStatus?.state]);

  useEffect(() => {
    if (backfillStatus?.finishedAt) {
      fetchPages();
      fetchStats();
      if (activeSlug) fetchPage(activeSlug);
    }
  }, [backfillStatus?.finishedAt]);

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
    setError('');
    try {
      const res = await fetch('/api/wiki/backfill-chat?batchSize=0', { method: 'POST' });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json?.error || json?.message || 'Chat backfill request failed');
      }

      setBackfillStatus(json.data);
    } catch (err) {
      console.error('Backfill failed:', err);
      setError(`Chat backfill failed: ${err.message}`);
    } finally {
      setLoading(false);
    }
  };

  const handleLint = async () => {
    setLoading(true);
    setLinting(true);
    setLintResult(null);
    setError('');
    try {
      const res = await fetch('/api/wiki/lint?fix=1', { method: 'POST' });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error || 'Wiki lint request failed');
      setLintResult(json.data);
      await fetchPages();
      await fetchStats();
      if (activeSlug) await fetchPage(activeSlug);
    } catch (err) {
      console.error('Lint failed:', err);
      setError(`Wiki lint failed: ${err.message}`);
    } finally {
      setLoading(false);
      setLinting(false);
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
        {lintResult && (
          <section aria-label="Wiki lint results" className="m-4 rounded border border-gray-700 bg-gray-900 p-4 text-sm text-gray-200">
            <h3 role="status" className="font-semibold">
              Lint complete: {lintResult.totalPages} pages scanned, {lintResult.issues.length} issues remaining
            </h3>
            <p className="mt-1">
              Rebuilt {lintResult.fixes.outboundRebuilt} outbound and {lintResult.fixes.inboundRebuilt} inbound link lists.
              {' '}Page text was not changed.
            </p>
            {lintResult.issues.length === 0 ? <p className="mt-2">No issues found.</p> : (
              <ul className="mt-2 max-h-80 overflow-y-auto space-y-2">
                {lintResult.issues.map((issue, index) => (
                  <li key={`${issue.page}-${issue.type}-${index}`}>
                    <button onClick={() => handleWikiLinkClick(issue.page)} className="text-blue-400 underline">
                      {issue.page}
                    </button>
                    {' '}&mdash; {issue.type}: {issue.detail}
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
        {backfillStatus && backfillStatus.state !== 'idle' && (
          <div role="status" className="m-4 rounded border border-gray-700 bg-gray-900 p-4 text-sm text-gray-200">
            <h3 className="font-semibold">
              {backfillStatus.state === 'running' ? 'Chat backfill is running in the background'
                : backfillStatus.state === 'failed' ? 'Chat backfill failed'
                  : backfillStatus.disabled ? 'Chat extraction is disabled'
                    : backfillStatus.failed > 0 ? 'Chat backfill finished with errors'
                      : 'Chat backfill complete'}
            </h3>
            <p className="mt-1">
              Processed: {backfillStatus.processed ?? 0} / {backfillStatus.total ?? '?'}.
              {' '}Exchanges updating pages: {backfillStatus.withUpdates ?? 0}.
              {' '}No new facts: {backfillStatus.noUpdates ?? 0}.
              {' '}Failed: {backfillStatus.failed ?? 0}.
              {' '}Missing response: {backfillStatus.skippedNoAssistant ?? 0}.
            </p>
            {backfillStatus.state === 'running' && <p className="mt-1 text-gray-400">Model calls may take several minutes. You can leave this page and return to check progress.</p>}
            {backfillStatus.disabled && <p className="mt-1">Enable Chat Extraction in Wiki Settings, then retry.</p>}
            {backfillStatus.state === 'completed' && !backfillStatus.disabled && backfillStatus.total === 0 && (
              <p className="mt-1">No unprocessed chat messages were found. Previously processed chats are not extracted again.</p>
            )}
            {backfillStatus.error && <p className="mt-2 text-red-300">{backfillStatus.error}</p>}
            {backfillStatus.errors?.map(item => (
              <p key={item.messageId} className="mt-2 text-red-300">Message #{item.messageId}: {item.error}</p>
            ))}
            {backfillStatus.failed > 0 && <p className="mt-2">Failed exchanges remain pending for retry. Check the errors above and the server logs.</p>}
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
                  disabled={loading || backfillStatus?.state === 'running'}
                  className="px-4 py-2 bg-purple-600 hover:bg-purple-700 disabled:opacity-50 rounded-lg text-white text-sm"
                >
                  {backfillStatus?.state === 'running' ? 'Backfilling...' : 'Backfill from Chat'}
                </button>
                <button
                  onClick={handleLint}
                  disabled={loading}
                  className="px-4 py-2 bg-gray-700 hover:bg-gray-600 disabled:opacity-50 rounded-lg text-white text-sm"
                >
                  {linting ? 'Linting...' : 'Lint Wiki'}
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
