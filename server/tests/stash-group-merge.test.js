const test = require('node:test');
const assert = require('node:assert/strict');
const { mergeGroups } = require('../services/stashGroupMergeService');
const { MANUAL_FIELD } = require('../services/stashGroupPerformerService');

function fixture({ failScene = false, failDelete = false, failLocal = false, missingGroup = false } = {}) {
  const calls = [];
  const shared = {
    id: 'shared',
    groups: [
      { group: { id: 'keep' }, scene_index: 0 },
      { group: { id: 'remove' }, scene_index: 9 },
      { group: { id: 'unrelated' }, scene_index: 4 }
    ]
  };
  const sourceOnly = {
    id: 'source-scene',
    groups: [
      { group: { id: 'remove' }, scene_index: 2 },
      { group: { id: 'unrelated' }, scene_index: 3 }
    ]
  };
  const rows = [
    {
      id: 'remove', name: 'Other Movie', aliases: 'Other Alias', url: 'https://other/movie', geviUrl: 'https://gevi/video/2',
      scenes: [{ sceneId: shared.id, sceneIndex: 9 }, { sceneId: sourceOnly.id, sceneIndex: 2 }],
      tags: [{ tagId: 'tag-2' }], performers: [{ performerId: 'p1', source: 'manual' }]
    },
    {
      id: 'keep', name: 'Main Movie', aliases: 'Main Alias', url: '["https://main/movie"]',
      scenes: [{ sceneId: shared.id, sceneIndex: 0 }],
      tags: [{ tagId: 'tag-1' }], performers: [{ performerId: 'p1', source: 'scene' }]
    }
  ];
  const live = {
    keep: {
      id: 'keep', name: 'Main Movie', aliases: 'Remote Alias', urls: ['https://stash-only/movie'],
      tags: [{ id: 'tag-1', name: 'Tag 1' }], scenes: [shared]
    },
    remove: {
      id: 'remove', name: 'Other Movie', aliases: 'Other Alias', urls: ['https://other/movie'],
      tags: [{ id: 'tag-2', name: 'Tag 2' }], scenes: [shared, sourceOnly],
      custom_fields: { [MANUAL_FIELD]: 'p2' }
    }
  };
  const record = key => async args => { calls.push([key, args]); };
  const prisma = {
    stashGroup: {
      findMany: async () => rows,
      findUnique: async () => ({ id: 'keep', name: 'Main Movie' }),
      update: async args => {
        calls.push(['local.group.update', args]);
        if (failLocal) throw new Error('Database unavailable');
      },
      deleteMany: record('local.group.deleteMany')
    },
    stashGroupScene: { upsert: record('local.scene.upsert') },
    stashGroupTag: { upsert: record('local.tag.upsert') },
    stashGroupPerformer: { upsert: record('local.performer.upsert') },
    stashTag: { upsert: record('local.tag.ensure') },
    stashScene: {
      findMany: async () => [
        { id: shared.id, performers: [] },
        { id: sourceOnly.id, performers: [{ performerId: 'p3' }] }
      ]
    },
    $transaction: async callback => {
      calls.push(['transaction']);
      return callback(prisma);
    }
  };
  const graphql = async (query, variables) => {
    if (query.includes('findGroup')) return { findGroup: missingGroup ? null : live[variables.id] };
    if (query.includes('groupUpdate')) {
      calls.push(['stash.group.update', variables.input]);
      return {
        groupUpdate: {
          id: 'keep', name: 'Main Movie', aliases: variables.input.aliases, urls: variables.input.urls,
          tags: [...live.keep.tags, ...live.remove.tags], front_image_path: 'https://stash/keep/front',
          synopsis: 'Main plot'
        }
      };
    }
    if (query.includes('sceneUpdate')) {
      calls.push(['stash.scene.update', variables.input]);
      return { sceneUpdate: failScene ? null : { id: variables.input.id } };
    }
    if (query.includes('groupDestroy')) {
      calls.push(['stash.group.destroy', variables.input]);
      return { groupDestroy: !failDelete };
    }
    throw new Error(`Unexpected GraphQL operation: ${query}`);
  };
  return { prisma, graphql, calls, rows, live };
}

const merge = dependencies => mergeGroups({
  ...dependencies, primaryGroupId: 'keep', mergeGroupIds: ['remove']
});

test('merges movies in Stash and locally, preserving scene numbers, other memberships, URLs, tags and performers', async () => {
  const state = fixture();
  const result = await merge(state);
  assert.equal(result.group.id, 'keep');
  assert.equal(result.mergedSceneCount, 2);
  assert.equal(result.mergedCount, 1);

  const input = state.calls.find(([key]) => key === 'stash.group.update')[1];
  assert.deepEqual(new Set(input.urls), new Set([
    'https://main/movie', 'https://other/movie', 'https://gevi/video/2', 'https://stash-only/movie'
  ]));
  assert.deepEqual(new Set(input.aliases.split(', ')), new Set(['Main Alias', 'Other Movie', 'Other Alias', 'Remote Alias']));
  assert.deepEqual(new Set(input.tag_ids), new Set(['tag-1', 'tag-2']));
  assert.deepEqual(input.custom_fields, { partial: { [MANUAL_FIELD]: 'p1,p2' } });
  assert.equal(input.front_image, undefined);
  assert.equal(input.name, undefined);

  const scenes = state.calls.filter(([key]) => key === 'stash.scene.update').map(([, value]) => value);
  assert.equal(scenes.length, 2);
  assert.deepEqual(scenes[0], {
    id: 'shared',
    groups: [{ group_id: 'unrelated', scene_index: 4 }, { group_id: 'keep', scene_index: 0 }]
  });
  assert.deepEqual(scenes[1], {
    id: 'source-scene',
    groups: [{ group_id: 'unrelated', scene_index: 3 }, { group_id: 'keep', scene_index: 2 }]
  });
  const keys = state.calls.map(([key]) => key);
  assert.ok(keys.lastIndexOf('stash.scene.update') < keys.indexOf('stash.group.destroy'));
  assert.ok(keys.indexOf('stash.group.destroy') < keys.indexOf('transaction'));
  const primary = state.calls.find(([key]) => key === 'local.group.update')[1].data;
  assert.equal(primary.frontImage, 'https://stash/keep/front');
  assert.equal(primary.geviUrl, 'https://gevi/video/2');
  const performers = state.calls.filter(([key]) => key === 'local.performer.upsert').map(([, args]) => args.create);
  assert.deepEqual(performers, [
    { groupId: 'keep', performerId: 'p1', source: 'manual' },
    { groupId: 'keep', performerId: 'p3', source: 'scene' }
  ]);
  assert.deepEqual(state.calls.find(([key]) => key === 'local.group.deleteMany')[1], {
    where: { id: { in: ['remove'] } }
  });
});

test('rejects invalid and self-merge requests before contacting Stash or writing locally', async () => {
  for (const mergeGroupIds of [['keep'], [], ['remove', 'remove'], 'remove', [null]]) {
    const state = fixture();
    await assert.rejects(mergeGroups({ ...state, primaryGroupId: 'keep', mergeGroupIds }), { status: 400 });
    assert.deepEqual(state.calls, []);
  }
});

test('does not delete source movies or change local data when scene transfer fails', async () => {
  const state = fixture({ failScene: true });
  await assert.rejects(merge(state), /did not update scene/);
  assert.ok(!state.calls.some(([key]) => key === 'stash.group.destroy' || key === 'transaction'));
});

test('does not remove local movies when Stash deletion fails or a remote movie is missing', async () => {
  const deletion = fixture({ failDelete: true });
  await assert.rejects(merge(deletion), /did not delete/);
  assert.ok(!deletion.calls.some(([key]) => key === 'transaction'));
  const missing = fixture({ missingGroup: true });
  await assert.rejects(merge(missing), /not found in Stash/);
  assert.deepEqual(missing.calls, []);
});

test('surfaces recovery instructions if local persistence fails after Stash accepts the merge', async () => {
  const state = fixture({ failLocal: true });
  await assert.rejects(merge(state), /merged in Stash.*Run Stash sync to recover/);
  assert.ok(!state.calls.some(([key]) => key === 'local.group.deleteMany'));
});
