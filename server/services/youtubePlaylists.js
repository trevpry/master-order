// Reads YouTube channel playlists and playlist contents from YouTube's page data
// (ytInitialData + the youtubei "browse" continuation API) without a browser.
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const HEADERS = { 'User-Agent': USER_AGENT, 'Accept-Language': 'en-US,en;q=0.9', Cookie: 'CONSENT=YES+1; SOCS=CAI' };
const MAX_PAGES = 200;
const PLAYLIST_ID = /^[A-Za-z0-9_-]{10,64}$/;

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const value of Object.values(node)) walk(value, visit);
}

function text(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  return value.content || value.simpleText || (value.runs || []).map(run => run.text).join('') || '';
}

function channelPlaylistsUrl(channelUrl) {
  const url = new URL(channelUrl);
  if (!/(^|\.)youtube\.com$/.test(url.hostname)) throw new Error('A YouTube channel URL is required');
  const base = url.pathname.replace(/\/+$/, '').replace(/\/(videos|featured|streams|shorts|playlists|about|community|podcasts|live)$/, '');
  return `https://www.youtube.com${base}/playlists`;
}

class YouTubePlaylists {
  constructor({ fetchImpl = (...args) => fetch(...args) } = {}) {
    this.fetch = fetchImpl;
  }

  async loadPage(url) {
    const response = await this.fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`YouTube returned ${response.status} for ${url}`);
    const html = await response.text();
    const match = html.match(/var ytInitialData = (\{.*?\});<\/script>/s);
    if (!match) throw new Error(`Could not read YouTube page data from ${url}`);
    return {
      data: JSON.parse(match[1]),
      apiKey: html.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1],
      clientVersion: html.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/)?.[1] || '2.20240101.00.00'
    };
  }

  // Calls visit() on every node of the page's main contents, following continuation pages.
  async forEachItem(url, visit, playlistId) {
    const { data, apiKey, clientVersion } = await this.loadPage(url);
    let root = data.contents;
    for (let page = 0; root && page < MAX_PAGES; page += 1) {
      if (playlistId) {
        let playlistContents;
        walk(root, node => {
          const section = node.itemSectionRenderer || node.playlistVideoListRenderer
            || node.appendContinuationItemsAction || node.reloadContinuationItemsCommand;
          if (section && (section.targetId === playlistId || section.playlistId === playlistId)) {
            playlistContents = section;
          }
        });
        root = playlistContents || root;
      }
      let token = null;
      walk(root, node => {
        visit(node);
        token ||= node.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token
          || node.continuationItemViewModel?.continuationCommand?.innertubeCommand?.continuationCommand?.token
          || null;
      });
      if (!token) return;
      if (page === MAX_PAGES - 1) throw new Error('YouTube playlist pagination limit reached; no complete result is available');
      const response = await this.fetch(`https://www.youtube.com/youtubei/v1/browse?prettyPrint=false${apiKey ? `&key=${apiKey}` : ''}`, {
        method: 'POST',
        signal: AbortSignal.timeout(30000),
        headers: { ...HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion, hl: 'en', gl: 'US' } }, continuation: token })
      });
      if (!response.ok) throw new Error(`YouTube continuation request failed (${response.status})`);
      const next = await response.json();
      root = next.onResponseReceivedActions || next.onResponseReceivedEndpoints || null;
      if (!root) throw new Error('YouTube returned an invalid playlist continuation response');
    }
  }

  async getChannelPlaylists(channelUrl) {
    const playlists = new Map();
    await this.forEachItem(channelPlaylistsUrl(channelUrl), node => {
      const lockup = node.lockupViewModel;
      if (lockup?.contentType === 'LOCKUP_CONTENT_TYPE_PLAYLIST' && lockup.contentId) {
        const count = JSON.stringify(lockup.contentImage || {}).match(/"text":"([\d,]+) (?:videos?|episodes?|lessons?)"/i)?.[1];
        playlists.set(lockup.contentId, {
          id: lockup.contentId,
          title: text(lockup.metadata?.lockupMetadataViewModel?.title) || lockup.contentId,
          videoCount: count ? Number(count.replace(/,/g, '')) : null
        });
      }
      const grid = node.gridPlaylistRenderer;
      if (grid?.playlistId && !playlists.has(grid.playlistId)) {
        const count = text(grid.videoCountShortText || grid.videoCountText).replace(/[^\d]/g, '');
        playlists.set(grid.playlistId, { id: grid.playlistId, title: text(grid.title) || grid.playlistId, videoCount: count ? Number(count) : null });
      }
    });
    return [...playlists.values()];
  }

  async getPlaylistVideos(playlistId) {
    if (!PLAYLIST_ID.test(playlistId || '')) throw new Error(`Invalid playlist ID: ${playlistId}`);
    const videos = [];
    await this.forEachItem(`https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`, node => {
      const lockup = node.lockupViewModel;
      const legacy = node.playlistVideoRenderer;
      const id = lockup?.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO' ? lockup.contentId : legacy?.videoId;
      if (/^[A-Za-z0-9_-]{11}$/.test(id || '')) {
        videos.push({
          id,
          title: text(legacy?.title || lockup?.metadata?.lockupMetadataViewModel?.title) || `YouTube video (${id})`,
          url: `https://www.youtube.com/watch?v=${id}`,
          available: legacy?.isPlayable !== false
        });
      }
    }, playlistId);
    return videos;
  }

  async getPlaylistVideoIds(playlistId) {
    const videos = await this.getPlaylistVideos(playlistId);
    return [...new Set(videos.map(video => video.id))];
  }
}

// selectedPlaylists is stored as a JSON array of { id, title } on HistoryChannel.
function parseSelectedPlaylists(value) {
  if (!value) return [];
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(parsed)
      ? parsed.filter(item => PLAYLIST_ID.test(item?.id || '')).map(item => ({ id: item.id, title: String(item.title || item.id) }))
      : [];
  } catch {
    return [];
  }
}

module.exports = { YouTubePlaylists, channelPlaylistsUrl, parseSelectedPlaylists, PLAYLIST_ID };
