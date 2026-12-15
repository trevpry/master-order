class SceneUrlUpdateError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'SceneUrlUpdateError';
    this.status = status;
  }
}

async function replaceSceneEpisodeUrls({ prisma, graphql, sceneId, episodeUrls }) {
  if (!Array.isArray(episodeUrls) || episodeUrls.some(url => typeof url !== 'string')) {
    throw new SceneUrlUpdateError('Episode URLs must be an array of strings');
  }
  const urls = [...new Set(episodeUrls.map(url => url.trim()).filter(Boolean))];
  if (typeof graphql !== 'function') {
    throw new SceneUrlUpdateError('Stash is not configured or reachable', 503);
  }
  const scene = await prisma.stashScene.findUnique({ where: { id: sceneId }, select: { id: true } });
  if (!scene) throw new SceneUrlUpdateError('Scene not found', 404);

  const result = await graphql(`
    mutation ReplaceSceneUrls($input: SceneUpdateInput!) {
      sceneUpdate(input: $input) { id urls }
    }
  `, { input: { id: sceneId, urls } });
  if (!result?.sceneUpdate || !Array.isArray(result.sceneUpdate.urls)) {
    throw new SceneUrlUpdateError('Stash did not confirm the scene URL update', 502);
  }

  try {
    return await prisma.stashScene.update({
      where: { id: sceneId },
      data: { episodeUrls: JSON.stringify(result.sceneUpdate.urls) }
    });
  } catch (error) {
    throw new SceneUrlUpdateError(
      `URLs changed in Stash, but the local update failed. Save again to retry: ${error.message}`,
      502
    );
  }
}

module.exports = { replaceSceneEpisodeUrls, SceneUrlUpdateError };
