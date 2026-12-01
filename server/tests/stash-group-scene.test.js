const test = require('node:test');
const assert = require('node:assert/strict');
const { updateSceneNumber } = require('../services/stashGroupSceneService');

function fixture({ updateSceneResult = { id: 'scene-1' } } = {}) {
  const calls = [];
  const prisma = {
    stashGroupScene: {
      findUnique: async () => ({ groupId: 'movie-1', sceneId: 'scene-1', sceneIndex: 2 }),
      update: async args => {
        calls.push(['local.update', args]);
        return { ...args.data };
      }
    }
  };
  const graphql = async (query, variables) => {
    if (query.includes('findScene')) {
      calls.push(['stash.find', variables]);
      return {
        findScene: {
          id: 'scene-1',
          groups: [
            { group: { id: 'movie-1' }, scene_index: 2 },
            { group: { id: 'movie-2' }, scene_index: 8 }
          ]
        }
      };
    }
    if (query.includes('sceneUpdate')) {
      calls.push(['stash.update', variables.input]);
      return { sceneUpdate: updateSceneResult };
    }
    throw new Error(`Unexpected GraphQL operation: ${query}`);
  };
  return { prisma, graphql, calls };
}

test('updates a movie scene number in Stash and locally, preserving other movie links', async () => {
  const state = fixture();
  const result = await updateSceneNumber({
    ...state, groupId: 'movie-1', sceneId: 'scene-1', sceneNumber: 5
  });

  assert.deepEqual(result, { sceneIndex: 5 });
  assert.deepEqual(state.calls.find(([key]) => key === 'stash.update')[1], {
    id: 'scene-1',
    groups: [
      { group_id: 'movie-1', scene_index: 5 },
      { group_id: 'movie-2', scene_index: 8 }
    ]
  });
  assert.deepEqual(state.calls.find(([key]) => key === 'local.update')[1], {
    where: { groupId_sceneId: { groupId: 'movie-1', sceneId: 'scene-1' } },
    data: { sceneIndex: 5 }
  });
});

test('allows clearing a scene number and rejects invalid values before contacting Stash', async () => {
  const clearState = fixture();
  await updateSceneNumber({
    ...clearState, groupId: 'movie-1', sceneId: 'scene-1', sceneNumber: null
  });
  assert.equal(clearState.calls.find(([key]) => key === 'local.update')[1].data.sceneIndex, null);

  for (const sceneNumber of ['', -1, 1.5, '4']) {
    const state = fixture();
    await assert.rejects(
      updateSceneNumber({ ...state, groupId: 'movie-1', sceneId: 'scene-1', sceneNumber }),
      { status: 400 }
    );
    assert.deepEqual(state.calls, []);
  }
});

test('does not write locally when Stash does not confirm the update', async () => {
  const state = fixture({ updateSceneResult: null });
  await assert.rejects(
    updateSceneNumber({ ...state, groupId: 'movie-1', sceneId: 'scene-1', sceneNumber: 5 }),
    { status: 502 }
  );
  assert.ok(!state.calls.some(([key]) => key === 'local.update'));
});
