const fs = require('fs/promises');
const path = require('path');
const { createHash, randomUUID } = require('crypto');
const axios = require('axios');
const sharp = require('sharp');
const { stashPathToLocal, waitForStashJob } = require('./groupSceneSplitService');

const IMAGE_FIELDS = 'id title urls paths { thumbnail image } performers { id } files { path }';
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

function normalizeImageSources(images) {
  if (!Array.isArray(images) || images.some(image => typeof image !== 'string')) {
    throw new Error('Selected images must be an array of image URLs');
  }
  return [...new Set(images.filter(image => image.trim()).map(image => {
    const value = image.trim();
    if (/^data:image\/[\w.+-]+;base64,/.test(value)) {
      if (value.length > MAX_IMAGE_BYTES * 1.4) throw new Error('Selected image exceeds 20 MB');
      return value;
    }
    const parsed = new URL(value, 'http://localhost');
    if (['/api/stash/gevi-image-proxy', '/api/stash/external-image-proxy'].includes(parsed.pathname)) {
      return normalizeImageSources([parsed.searchParams.get('url')])[0];
    }
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('Selected images must use HTTP or HTTPS URLs');
    }
    return url.href;
  }))];
}

async function getPerformerImages({ graphql, performerId, page = 1, perPage = 40 }) {
  const result = await graphql(`
    query PerformerImages($performerId: [ID!]!, $page: Int!, $perPage: Int!) {
      findImages(image_filter: { performers: { value: $performerId, modifier: INCLUDES } },
        filter: { page: $page, per_page: $perPage, sort: "created_at", direction: DESC }) {
        count images { id title paths { thumbnail image } }
      }
    }
  `, { performerId: [performerId], page, perPage });
  if (!result?.findImages) throw new Error('Stash did not return performer images');
  return result.findImages;
}

async function findImageByPath(graphql, filePath) {
  const result = await graphql(`
    query PerformerImageByPath($path: String!) {
      findImages(image_filter: { path: { value: $path, modifier: EQUALS } },
        filter: { per_page: 10 }) { images { ${IMAGE_FIELDS} } }
    }
  `, { path: filePath });
  return (result?.findImages?.images || []).find(image =>
    image.files?.some(file => file.path === filePath)) || null;
}

async function getImportDirectory(graphql) {
  const result = await graphql(`
    query PerformerImageLibrary { configuration { general { stashes { path excludeImage } } } }
  `);
  const libraries = (result?.configuration?.general?.stashes || []).filter(library => !library.excludeImage);
  const errors = [];
  for (const library of libraries) {
    const localRoot = stashPathToLocal(library.path);
    try {
      // Check the mounted root before creating anything; never create a missing mount.
      await fs.access(localRoot, fs.constants.W_OK);
      const localDirectory = path.join(localRoot, 'performer-images');
      await fs.mkdir(localDirectory, { recursive: true });
      // Stash may run as a different user, and the app's umask can make this directory private.
      await fs.chmod(localDirectory, 0o755);
      return {
        localDirectory,
        stashDirectory: pathForStash(library.path, 'performer-images')
      };
    } catch (error) {
      errors.push(`${library.path}: ${error.message}`);
    }
  }
  throw new Error(`No writable image-enabled Stash library. Mount the library and configure STASH_PATH_MAP. ${errors.join('; ')}`);
}

function pathForStash(root, filename) {
  return /^[a-z]:[\\/]|^\\\\/i.test(root)
    ? path.win32.join(root, filename)
    : path.posix.join(root, filename);
}

async function downloadImage(source) {
  const data = source.startsWith('data:')
    ? Buffer.from(source.slice(source.indexOf(',') + 1), 'base64')
    : (await axios.get(source, {
        responseType: 'arraybuffer', timeout: 30000,
        maxContentLength: MAX_IMAGE_BYTES, maxBodyLength: MAX_IMAGE_BYTES,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Referer': `${new URL(source).origin}/`
        }
      })).data;
  return sharp(data).rotate().jpeg({ quality: 95 }).toBuffer();
}

async function importPerformerImages({ prisma, graphql, performerId, images }) {
  const sources = normalizeImageSources(images);
  if (sources.length === 0) return [];
  const directory = await getImportDirectory(graphql);
  const imported = [];
  for (const source of sources) {
    const filename = `${createHash('sha256').update(source).digest('hex')}.jpg`;
    const localPath = path.join(directory.localDirectory, filename);
    const stashPath = pathForStash(directory.stashDirectory, filename);
    let image = await findImageByPath(graphql, stashPath);
    if (!image) {
      try {
        await fs.access(localPath);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        const data = await downloadImage(source);
        const temporaryPath = `${localPath}.${randomUUID()}.tmp`;
        try {
          await fs.writeFile(temporaryPath, data, { flag: 'wx' });
          await fs.rename(temporaryPath, localPath);
        } finally {
          await fs.rm(temporaryPath, { force: true });
        }
      }
      // Also repair files left by earlier failed imports before asking Stash to scan them.
      await fs.chmod(localPath, 0o644);
      const scan = await graphql(`
        mutation ScanPerformerImage($input: ScanMetadataInput!) { metadataScan(input: $input) }
      `, { input: { paths: [stashPath], scanGenerateThumbnails: true } });
      if (!scan?.metadataScan) throw new Error('Stash did not start the image scan');
      await waitForStashJob(graphql, scan.metadataScan, { timeoutMs: 120000 });
      image = await findImageByPath(graphql, stashPath);
      if (!image) {
        throw new Error(`Stash did not index "${stashPath}" (saved at "${localPath}"). Check Stash scan logs for permissions, image exclusions, or library path mapping errors.`);
      }
    }
    const performerIds = [...new Set([...(image.performers || []).map(performer => performer.id), performerId])];
    const urls = [...new Set([...(image.urls || []), ...(!source.startsWith('data:') ? [source] : [])])];
    const result = await graphql(`
      mutation TagPerformerImage($input: ImageUpdateInput!) { imageUpdate(input: $input) { ${IMAGE_FIELDS} } }
    `, { input: { id: image.id, performer_ids: performerIds, urls } });
    const updated = result?.imageUpdate;
    if (!updated?.id || !updated.performers?.some(performer => performer.id === performerId)) {
      throw new Error('Stash did not confirm performer tagging for an imported image');
    }
    const data = {
      title: updated.title || null, path: updated.files?.[0]?.path || stashPath,
      url: updated.urls?.[0] || null, lastSyncedAt: new Date()
    };
    await prisma.stashImage.upsert({
      where: { id: updated.id }, create: { id: updated.id, ...data }, update: data
    });
    await prisma.stashImagePerformer.upsert({
      where: { imageId_performerId: { imageId: updated.id, performerId } },
      create: { imageId: updated.id, performerId }, update: {}
    });
    imported.push(updated.id);
  }
  return imported;
}

module.exports = { normalizeImageSources, getPerformerImages, importPerformerImages };
