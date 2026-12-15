const test = require('node:test');
const assert = require('node:assert/strict');
const { replaceSceneEpisodeUrls } = require('../services/stashSceneUrlService');

function fixture({ exists = true, failRemote = false, failLocal = false, confirmed = true } = {}) {
  const calls = [];
  const scene = { id: 'scene-1', episodeUrls: JSON.stringify(['https://old.example', 'https://keep.example']) };
  let stashUrls = ['https://old.example', 'https://keep.example'];
  const prisma = {
    stashScene: {
      findUnique: async () => exists ? { ...scene } : null,
      update: async ({ data }) => {
        calls.push('local');
        if (failLocal) throw new Error('Database unavailable');
        Object.assign(scene, data);
        return { ...scene };
      }
    }
  };
  const graphql = async (query, { input }) => {
    assert.match(query, /sceneUpdate/);
    calls.push('stash');
    assert.equal(input.id, scene.id);
    if (failRemote) throw new Error('Stash unavailable');
    if (!confirmed) return { sceneUpdate: null };
    stashUrls = [...input.urls];
    return { sceneUpdate: { id: scene.id, urls: stashUrls } };
  };
  return { prisma, graphql, sceneId: scene.id, calls, stashUrls: () => stashUrls };
}

test('editing and deleting URLs replace the list in Stash and persist on a fresh read', async () => {
  const state = fixture();
  const urls = ['https://edited.example'];
  await replaceSceneEpisodeUrls({ ...state, episodeUrls: urls });
  const reloaded = await state.prisma.stashScene.findUnique();
  assert.deepEqual(JSON.parse(reloaded.episodeUrls), urls);
  assert.deepEqual(state.stashUrls(), urls);
  assert.deepEqual(state.calls, ['stash', 'local']);
});

test('deleting every URL persists an empty list in both stores', async () => {
  const state = fixture();
  await replaceSceneEpisodeUrls({ ...state, episodeUrls: [] });
  assert.deepEqual(state.stashUrls(), []);
  assert.equal((await state.prisma.stashScene.findUnique()).episodeUrls, '[]');
});

test('trims and deduplicates URLs while preserving their order', async () => {
  const state = fixture();
  await replaceSceneEpisodeUrls({
    ...state,
    episodeUrls: [' https://keep.example ', '', 'https://keep.example', ' https://new.example ']
  });
  assert.deepEqual(state.stashUrls(), ['https://keep.example', 'https://new.example']);
});

test('rejects invalid input, missing scenes and unavailable Stash without writing', async () => {
  for (const episodeUrls of [undefined, null, 'url', [null], [{ url: 'https://example.test' }]]) {
    const state = fixture();
    await assert.rejects(replaceSceneEpisodeUrls({ ...state, episodeUrls }), { status: 400 });
    assert.deepEqual(state.calls, []);
  }
  const missing = fixture({ exists: false });
  await assert.rejects(replaceSceneEpisodeUrls({ ...missing, episodeUrls: [] }), { status: 404 });
  assert.deepEqual(missing.calls, []);
  const unavailable = fixture();
  await assert.rejects(replaceSceneEpisodeUrls({ ...unavailable, graphql: null, episodeUrls: [] }), { status: 503 });
  assert.deepEqual(unavailable.calls, []);
});

test('remote failures do not change local URLs', async () => {
  for (const options of [{ failRemote: true }, { confirmed: false }]) {
    const state = fixture(options);
    await assert.rejects(replaceSceneEpisodeUrls({ ...state, episodeUrls: [] }), /Stash/);
    assert.deepEqual(state.calls, ['stash']);
    assert.deepEqual(JSON.parse((await state.prisma.stashScene.findUnique()).episodeUrls),
      ['https://old.example', 'https://keep.example']);
  }
});

test('reports a local write failure after Stash succeeds', async () => {
  const state = fixture({ failLocal: true });
  await assert.rejects(replaceSceneEpisodeUrls({ ...state, episodeUrls: [] }),
    { status: 502, message: /URLs changed in Stash, but the local update failed/ });
});
