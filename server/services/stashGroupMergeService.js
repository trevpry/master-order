/**
 * Merges movie/group records in Stash before consolidating their local relationships.
 * Scene files are never deleted; unrelated group memberships and primary scene numbers are retained.
 */
const { buildGroupUpdateInput, localGroupData, GroupEditError, GROUP_UPDATE_MUTATION } = require('./stashGroupEditService');
const { MANUAL_FIELD } = require('./stashGroupPerformerService');

const GROUP_QUERY = `
  query MergeGroup($id: ID!) {
    findGroup(id: $id) {
      id name aliases urls
      tags { id name }
      custom_fields
      scenes { id groups { group { id } scene_index } }
    }
  }
`;

function validateGroupMerge(primaryGroupId, mergeGroupIds) {
  if (typeof primaryGroupId !== 'string' || !primaryGroupId.trim() ||
      !Array.isArray(mergeGroupIds) || mergeGroupIds.length === 0 ||
      mergeGroupIds.some(id => typeof id !== 'string' || !id.trim())) {
    throw new GroupEditError('Primary movie ID and a non-empty list of movie IDs are required');
  }
  if (mergeGroupIds.includes(primaryGroupId)) throw new GroupEditError('Cannot merge a movie into itself');
  if (new Set(mergeGroupIds).size !== mergeGroupIds.length) throw new GroupEditError('Duplicate movie IDs are not allowed');
}

function groupUrls(group) {
  const value = group.url;
  const urls = !value ? [] : Array.isArray(value) ? value : String(value).trim().startsWith('[') ? JSON.parse(value) : [value];
  if (!Array.isArray(urls)) throw new GroupEditError(`Invalid URLs for movie ${group.id}`);
  return [...urls, group.geviUrl].map(url => typeof url === 'string' ? url.trim() : url?.url).filter(Boolean);
}

async function mergeGroups({ prisma, graphql, primaryGroupId, mergeGroupIds, mergedData = {} }) {
  validateGroupMerge(primaryGroupId, mergeGroupIds);
  if (!mergedData || typeof mergedData !== 'object' || Array.isArray(mergedData)) {
    throw new GroupEditError('Merged movie data must be an object');
  }
  if (typeof graphql !== 'function') throw new GroupEditError('Stash sync service not initialized', 503);

  const ids = [primaryGroupId, ...mergeGroupIds];
  const rows = await prisma.stashGroup.findMany({
    where: { id: { in: ids } },
    include: { scenes: true, tags: true, performers: true }
  });
  if (rows.length !== ids.length) throw new GroupEditError('One or more movies not found', 404);
  const groups = ids.map(id => rows.find(group => group.id === id));
  const primary = groups[0];
  const liveGroups = [];
  for (const id of ids) {
    const data = await graphql(GROUP_QUERY, { id });
    if (!data?.findGroup) throw new GroupEditError(`Movie ${id} not found in Stash; sync before merging`, 409);
    liveGroups.push(data.findGroup);
  }

  const urls = [...new Set(groups.flatMap(groupUrls).concat(liveGroups.flatMap(group => group.urls || [])))];
  const tags = new Map(liveGroups.flatMap(group => group.tags || []).map(tag => [tag.id, tag]));
  const tagIds = [...new Set([...tags.keys(), ...groups.flatMap(group => (group.tags || []).map(tag => tag.tagId))])];
  const body = {};
  for (const key of ['name', 'date', 'duration', 'director', 'synopsis', 'rating']) {
    if (mergedData[key] !== undefined && mergedData[key] !== null && mergedData[key] !== '') {
      body[key] = mergedData[key];
    }
  }
  if (mergedData.studioId || mergedData.studio?.id) body.studioId = mergedData.studioId || mergedData.studio.id;
  for (const key of ['frontImage', 'backImage']) {
    if (mergedData[key] && mergedData[key] !== primary[key]) body[key] = mergedData[key];
  }
  const name = body.name || liveGroups[0].name;
  body.aliases = [...new Set([
    ...groups.flatMap(group => [group.name, ...(group.aliases || '').split(',')]),
    ...liveGroups.flatMap(group => [group.name, ...(group.aliases || '').split(',')])
  ].map(alias => alias.trim()).filter(alias => alias && alias !== name))].join(', ');
  body.urls = urls;
  body.tagIds = tagIds;
  const input = buildGroupUpdateInput(primaryGroupId, body);

  const performers = new Map();
  for (const group of groups) {
    for (const link of group.performers || []) {
      const current = performers.get(link.performerId);
      if (!current || link.source === 'manual') performers.set(link.performerId, link);
    }
  }
  const manualIds = [...new Set([
    ...[...performers.values()].filter(link => link.source === 'manual').map(link => link.performerId),
    ...liveGroups.flatMap(group => String(group.custom_fields?.[MANUAL_FIELD] || '').split(',').map(id => id.trim()).filter(Boolean))
  ])];
  if (manualIds.length > 0) input.custom_fields = { partial: { [MANUAL_FIELD]: manualIds.join(',') } };

  const scenes = new Map();
  const sceneIndexes = new Map();
  for (const group of liveGroups) {
    for (const scene of group.scenes || []) {
      scenes.set(scene.id, scene);
      const index = scene.groups.find(link => link.group.id === group.id)?.scene_index ?? null;
      if (!sceneIndexes.has(scene.id) || sceneIndexes.get(scene.id) === null) sceneIndexes.set(scene.id, index);
    }
  }
  for (const group of groups) {
    for (const link of group.scenes) {
      if (!scenes.has(link.sceneId)) {
        const data = await graphql(
          'query MergeScene($id: ID!) { findScene(id: $id) { id groups { group { id } scene_index } } }',
          { id: link.sceneId }
        );
        if (!data?.findScene) throw new GroupEditError(`Scene ${link.sceneId} not found in Stash; sync before merging`, 409);
        scenes.set(link.sceneId, data.findScene);
      }
      if (!sceneIndexes.has(link.sceneId) || sceneIndexes.get(link.sceneId) === null) {
        sceneIndexes.set(link.sceneId, link.sceneIndex ?? null);
      }
    }
  }

  // Validate and read every relationship before the first remote mutation.
  const updated = await graphql(GROUP_UPDATE_MUTATION, { input });
  const stashGroup = updated?.groupUpdate;
  if (!stashGroup) throw new GroupEditError('Stash did not return the merged movie', 502);
  for (const scene of scenes.values()) {
    const memberships = scene.groups.filter(link => !ids.includes(link.group.id))
      .map(link => ({ group_id: link.group.id, scene_index: link.scene_index }));
    memberships.push({ group_id: primaryGroupId, scene_index: sceneIndexes.get(scene.id) });
    const result = await graphql(
      'mutation MergeScene($input: SceneUpdateInput!) { sceneUpdate(input: $input) { id } }',
      { input: { id: scene.id, groups: memberships } }
    );
    if (!result?.sceneUpdate) throw new GroupEditError(`Stash did not update scene ${scene.id}; no source movies were deleted`, 502);
  }
  for (const id of mergeGroupIds) {
    const result = await graphql(
      'mutation MergeGroupDestroy($input: GroupDestroyInput!) { groupDestroy(input: $input) }',
      { input: { id } }
    );
    if (result?.groupDestroy !== true) throw new GroupEditError(`Stash did not delete merged movie ${id}; sync before retrying`, 502);
  }

  try {
    await prisma.$transaction(async tx => {
      if (stashGroup.studio) {
        await tx.stashStudio.upsert({
          where: { id: stashGroup.studio.id }, update: {},
          create: { id: stashGroup.studio.id, name: stashGroup.studio.name }
        });
      }
      for (const tag of tags.values()) {
        await tx.stashTag.upsert({ where: { id: tag.id }, update: {}, create: { id: tag.id, name: tag.name } });
      }
      await tx.stashGroup.update({
        where: { id: primaryGroupId },
        data: { ...localGroupData(stashGroup), geviUrl: mergedData.geviUrl || groups.find(group => group.geviUrl)?.geviUrl || null }
      });
      const localScenes = await tx.stashScene.findMany({
        where: { id: { in: [...scenes.keys()] } },
        select: { id: true, performers: { select: { performerId: true } } }
      });
      for (const scene of localScenes) {
        const sceneIndex = sceneIndexes.get(scene.id);
        await tx.stashGroupScene.upsert({
          where: { groupId_sceneId: { groupId: primaryGroupId, sceneId: scene.id } },
          update: { sceneIndex }, create: { groupId: primaryGroupId, sceneId: scene.id, sceneIndex }
        });
        for (const link of scene.performers) {
          if (!performers.has(link.performerId)) performers.set(link.performerId, { source: 'scene' });
        }
      }
      for (const tagId of tagIds) {
        await tx.stashGroupTag.upsert({
          where: { groupId_tagId: { groupId: primaryGroupId, tagId } },
          update: {}, create: { groupId: primaryGroupId, tagId }
        });
      }
      for (const [performerId, link] of performers) {
        await tx.stashGroupPerformer.upsert({
          where: { groupId_performerId: { groupId: primaryGroupId, performerId } },
          update: { source: link.source }, create: { groupId: primaryGroupId, performerId, source: link.source }
        });
      }
      await tx.stashGroup.deleteMany({ where: { id: { in: mergeGroupIds } } });
    }, { timeout: 30000 });
  } catch (error) {
    throw new GroupEditError(`Movies merged in Stash, but local update failed. Run Stash sync to recover: ${error.message}`, 502);
  }
  const group = await prisma.stashGroup.findUnique({
    where: { id: primaryGroupId }, include: { studio: true, scenes: { include: { scene: true } } }
  });
  return { group, mergedSceneCount: scenes.size, mergedCount: mergeGroupIds.length };
}

module.exports = { mergeGroups, validateGroupMerge };
