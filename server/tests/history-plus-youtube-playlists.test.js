const test = require('node:test');
const assert = require('node:assert');
const { YouTubePlaylists, channelPlaylistsUrl, parseSelectedPlaylists } = require('../services/youtubePlaylists');

const page = (data) => ({
  ok: true,
  text: async () => `<script>var ytInitialData = ${JSON.stringify(data)};</script><script>"INNERTUBE_API_KEY":"KEY","INNERTUBE_CLIENT_VERSION":"2.1"</script>`
});
const json = (data) => ({ ok: true, json: async () => data });
const lockup = (contentId, contentType, title, count) => ({
  lockupViewModel: {
    contentId,
    contentType,
    metadata: { lockupMetadataViewModel: { title: { content: title } } },
    contentImage: count ? { overlays: [{ badge: { text: `${count} videos` } }] } : {}
  }
});

function fakeFetch(responses) {
  const calls = [];
  return {
    calls,
    fetchImpl: async (url, options = {}) => {
      calls.push({ url, body: options.body && JSON.parse(options.body) });
      const next = responses.shift();
      if (!next) throw new Error(`Unexpected request ${url}`);
      return next;
    }
  };
}

test('channelPlaylistsUrl strips channel tabs', () => {
  assert.equal(channelPlaylistsUrl('https://www.youtube.com/@HistoryTime/videos/'), 'https://www.youtube.com/@HistoryTime/playlists');
  assert.equal(channelPlaylistsUrl('https://youtube.com/channel/UC123'), 'https://www.youtube.com/channel/UC123/playlists');
  assert.throws(() => channelPlaylistsUrl('https://example.com/@x'));
});

test('getChannelPlaylists reads lockups and follows continuations', async () => {
  const { calls, fetchImpl } = fakeFetch([
    page({ contents: { items: [
      lockup('PLaaaaaaaaaa', 'LOCKUP_CONTENT_TYPE_PLAYLIST', 'Rome', '1,234'),
      lockup('dQw4w9WgXcQ', 'LOCKUP_CONTENT_TYPE_VIDEO', 'Not a playlist'),
      { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: 'T1' } } } }
    ] } }),
    json({ onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: [
      { gridPlaylistRenderer: { playlistId: 'PLbbbbbbbbbb', title: { runs: [{ text: 'Greece' }] }, videoCountShortText: { simpleText: '7' } } }
    ] } }] })
  ]);
  const playlists = await new YouTubePlaylists({ fetchImpl }).getChannelPlaylists('https://www.youtube.com/@Hist');
  assert.deepEqual(playlists, [
    { id: 'PLaaaaaaaaaa', title: 'Rome', videoCount: 1234 },
    { id: 'PLbbbbbbbbbb', title: 'Greece', videoCount: 7 }
  ]);
  assert.equal(calls[0].url, 'https://www.youtube.com/@Hist/playlists');
  assert.match(calls[1].url, /youtubei\/v1\/browse.*key=KEY/);
  assert.equal(calls[1].body.continuation, 'T1');
  assert.equal(calls[1].body.context.client.clientVersion, '2.1');
});

test('getPlaylistVideoIds collects new and legacy formats across pages without duplicates', async () => {
  const { fetchImpl } = fakeFetch([
    page({ contents: { items: [
      lockup('aaaaaaaaaaa', 'LOCKUP_CONTENT_TYPE_VIDEO', 'One'),
      { playlistVideoRenderer: { videoId: 'bbbbbbbbbbb' } },
      { continuationItemViewModel: { continuationCommand: { innertubeCommand: { continuationCommand: { token: 'T2' } } } } }
    ] } }),
    json({ onResponseReceivedActions: [{ items: [
      lockup('aaaaaaaaaaa', 'LOCKUP_CONTENT_TYPE_VIDEO', 'One again'),
      lockup('ccccccccccc', 'LOCKUP_CONTENT_TYPE_VIDEO', 'Three')
    ] }] })
  ]);
  const ids = await new YouTubePlaylists({ fetchImpl }).getPlaylistVideoIds('PLaaaaaaaaaa');
  assert.deepEqual(ids, ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc']);
  await assert.rejects(new YouTubePlaylists({ fetchImpl }).getPlaylistVideoIds('bad id!'), /Invalid playlist ID/);
});

test('parseSelectedPlaylists tolerates bad stored values', () => {
  assert.deepEqual(parseSelectedPlaylists(null), []);
  assert.deepEqual(parseSelectedPlaylists('not json'), []);
  assert.deepEqual(parseSelectedPlaylists('[{"id":"PLaaaaaaaaaa","title":"Rome"},{"id":"x"}]'), [{ id: 'PLaaaaaaaaaa', title: 'Rome' }]);
});

test('a complete playlist ignores sibling recommendations and their continuation', async () => {
  const playlistId = 'PLaaaaaaaaaa';
  const { calls, fetchImpl } = fakeFetch([
    page({ contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { content: {
      sectionListRenderer: { targetId: `VL${playlistId}`, contents: [
        { itemSectionRenderer: { targetId: playlistId, contents: [
          lockup('aaaaaaaaaaa', 'LOCKUP_CONTENT_TYPE_VIDEO', 'First'),
          lockup('bbbbbbbbbbb', 'LOCKUP_CONTENT_TYPE_VIDEO', 'Second'),
          lockup('aaaaaaaaaaa', 'LOCKUP_CONTENT_TYPE_VIDEO', 'Repeated')
        ] } },
        lockup('zzzzzzzzzzz', 'LOCKUP_CONTENT_TYPE_VIDEO', 'Not in the playlist'),
        { continuationItemViewModel: { continuationCommand: { innertubeCommand: {
          continuationCommand: { token: 'RECOMMENDATIONS' }
        } } } }
      ] }
    } } }] } } })
  ]);
  const videos = await new YouTubePlaylists({ fetchImpl }).getPlaylistVideos(playlistId);
  assert.deepEqual(videos.map(video => [video.id, video.title]), [
    ['aaaaaaaaaaa', 'First'], ['bbbbbbbbbbb', 'Second'], ['aaaaaaaaaaa', 'Repeated']
  ]);
  assert.equal(calls.length, 1);
});

test('playlist-specific pagination follows its own token and ignores unrelated continuation actions', async () => {
  const playlistId = 'PLaaaaaaaaaa';
  const continuation = token => ({
    continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token } } }
  });
  const { calls, fetchImpl } = fakeFetch([
    page({ contents: { items: [
      { playlistVideoListRenderer: { playlistId, contents: [
        { playlistVideoRenderer: { videoId: 'aaaaaaaaaaa' } }, continuation('PLAYLIST_PAGE_2')
      ] } },
      continuation('RECOMMENDATIONS')
    ] } }),
    json({ onResponseReceivedActions: [
      { appendContinuationItemsAction: { targetId: 'recommendations', continuationItems: [
        lockup('zzzzzzzzzzz', 'LOCKUP_CONTENT_TYPE_VIDEO', 'Unrelated'), continuation('MORE_RECOMMENDATIONS')
      ] } },
      { appendContinuationItemsAction: { targetId: playlistId, continuationItems: [
        lockup('bbbbbbbbbbb', 'LOCKUP_CONTENT_TYPE_VIDEO', 'Second')
      ] } }
    ] })
  ]);
  const videos = await new YouTubePlaylists({ fetchImpl }).getPlaylistVideos(playlistId);
  assert.deepEqual(videos.map(video => video.id), ['aaaaaaaaaaa', 'bbbbbbbbbbb']);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.continuation, 'PLAYLIST_PAGE_2');
});
