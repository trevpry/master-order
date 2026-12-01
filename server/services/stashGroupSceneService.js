class SceneNumberUpdateError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'SceneNumberUpdateError';
    this.status = status;
  }
}

const FIND_SCENE_QUERY = `
  query FindSceneForNumberUpdate($id: ID!) {
    findScene(id: $id) {
      id
      groups { group { id } scene_index }
    }
  }
`;

const UPDATE_SCENE_MUTATION = `
  mutation UpdateSceneNumber($input: SceneUpdateInput!) {
    sceneUpdate(input: $input) { id }
  }
`;

async function updateSceneNumber({ prisma, graphql, groupId, sceneId, sceneNumber }) {
  if (typeof groupId !== 'string' || !groupId.trim() ||
      typeof sceneId !== 'string' || !sceneId.trim()) {
    throw new SceneNumberUpdateError('Movie ID and scene ID are required');
  }
  if (sceneNumber !== null && (!Number.isInteger(sceneNumber) || sceneNumber < 0)) {
    throw new SceneNumberUpdateError('Scene number must be a non-negative integer or blank');
  }
  if (typeof graphql !== 'function') {
    throw new SceneNumberUpdateError('Stash sync service not initialized', 503);
  }

  const relationWhere = { groupId_sceneId: { groupId, sceneId } };
  const relation = await prisma.stashGroupScene.findUnique({ where: relationWhere });
  if (!relation) throw new SceneNumberUpdateError('Scene is not linked to this movie', 404);

  const sceneResult = await graphql(FIND_SCENE_QUERY, { id: sceneId });
  const scene = sceneResult?.findScene;
  if (!scene) throw new SceneNumberUpdateError('Scene not found in Stash; sync before updating', 404);

  const memberships = scene.groups || [];
  if (!memberships.some(link => link.group?.id === groupId)) {
    throw new SceneNumberUpdateError('Scene is not linked to this movie in Stash; sync before updating', 409);
  }

  const groups = memberships.map(link => ({
    group_id: link.group.id,
    scene_index: link.group.id === groupId ? sceneNumber : link.scene_index
  }));
  const updateResult = await graphql(UPDATE_SCENE_MUTATION, {
    input: { id: sceneId, groups }
  });
  if (!updateResult?.sceneUpdate) {
    throw new SceneNumberUpdateError('Stash did not update the scene number', 502);
  }

  try {
    return await prisma.stashGroupScene.update({
      where: relationWhere,
      data: { sceneIndex: sceneNumber }
    });
  } catch (error) {
    throw new SceneNumberUpdateError(
      `Scene number changed in Stash, but the local update failed. Run Stash sync to recover: ${error.message}`,
      502
    );
  }
}

module.exports = { updateSceneNumber, SceneNumberUpdateError };
