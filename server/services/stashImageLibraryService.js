async function listImages(graphql, { page, perPage, search, missingPerformers, galleryId }) {
  const imageFilter = {};
  if (missingPerformers) imageFilter.performer_count = { value: 0, modifier: 'EQUALS' };
  if (galleryId) imageFilter.galleries = { value: [galleryId], modifier: 'INCLUDES' };

  const result = await graphql(`
    query LibraryImages($filter: FindFilterType!, $imageFilter: ImageFilterType!) {
      findImages(filter: $filter, image_filter: $imageFilter) {
        count
        images { id title paths { thumbnail } files { path } performers { id name disambiguation image_path } galleries { id } }
      }
    }
  `, {
    filter: { page, per_page: perPage, sort: 'created_at', direction: 'DESC', ...(search ? { q: search } : {}) },
    imageFilter
  });
  const found = result?.findImages;
  if (!found || !Number.isInteger(found.count) || !Array.isArray(found.images)) {
    throw new Error('Stash did not return the image library');
  }
  return {
    items: found.images.map(image => ({
      id: image.id,
      title: image.title,
      thumbnail: image.paths?.thumbnail || null,
      filePaths: (image.files || []).map(file => file.path).filter(Boolean),
      performers: image.performers.map(performer => ({
        id: performer.id, name: performer.name, disambiguation: performer.disambiguation || null,
        hasImage: Boolean(performer.image_path)
      })),
      performerCount: image.performers.length,
      galleryCount: image.galleries.length
    })),
    total: found.count,
    page,
    perPage
  };
}

async function listGalleries(graphql, { page, perPage, search, missingPerformers }) {
  const galleryFilter = missingPerformers
    ? { performer_count: { value: 0, modifier: 'EQUALS' } }
    : {};
  const fetchPage = async (pageNumber, pageSize) => {
    const result = await graphql(`
      query LibraryGalleries($filter: FindFilterType!, $galleryFilter: GalleryFilterType!) {
        findGalleries(filter: $filter, gallery_filter: $galleryFilter) {
          count
          galleries { id title image_count paths { cover } folder { path } files { path } performers { id name disambiguation image_path } }
        }
      }
    `, {
      filter: { page: pageNumber, per_page: pageSize, sort: 'created_at', direction: 'DESC', ...(search ? { q: search } : {}) },
      galleryFilter
    });
    const found = result?.findGalleries;
    if (!found || !Number.isInteger(found.count) || !Array.isArray(found.galleries)) {
      throw new Error('Stash did not return the gallery library');
    }
    return found;
  };

  let found;
  if (!missingPerformers) {
    found = await fetchPage(page, perPage);
  } else {
    const items = [];
    const seen = new Set();
    let totalCandidates;
    let matchingCount = 0;
    let candidatePage = 1;
    do {
      const candidates = await fetchPage(candidatePage, 100);
      if ((totalCandidates !== undefined && candidates.count !== totalCandidates) ||
          (candidates.galleries.length === 0 && seen.size < candidates.count)) {
        throw new Error('Gallery library changed while loading; please retry');
      }
      totalCandidates = candidates.count;
      for (const gallery of candidates.galleries) {
        if (!gallery.id || seen.has(gallery.id) || !Number.isInteger(gallery.image_count) || gallery.image_count < 0) {
          throw new Error('Stash did not return a consistent gallery library');
        }
        seen.add(gallery.id);
      }

      const withImages = candidates.galleries.filter(gallery => gallery.image_count > 0);
      let missingCounts = {};
      if (withImages.length) {
        const variables = { filter: { page: 1, per_page: 1 } };
        const definitions = withImages.map((gallery, index) => {
          variables[`gallery${index}`] = {
            performer_count: { value: 0, modifier: 'EQUALS' },
            galleries: { value: [gallery.id], modifier: 'INCLUDES' }
          };
          return `$gallery${index}: ImageFilterType!`;
        });
        const fields = withImages.map((gallery, index) =>
          `gallery${index}: findImages(filter: $filter, image_filter: $gallery${index}) { count }`
        );
        missingCounts = await graphql(
          `query GalleryImagesMissingPerformers($filter: FindFilterType!, ${definitions.join(', ')}) { ${fields.join(' ')} }`,
          variables
        );
      }
      let imageIndex = 0;
      for (const gallery of candidates.galleries) {
        let isMissing = true;
        if (gallery.image_count > 0) {
          const count = missingCounts?.[`gallery${imageIndex++}`]?.count;
          if (!Number.isInteger(count) || count < 0) {
            throw new Error('Stash did not return missing-performer image counts');
          }
          isMissing = count > 0;
        }
        if (isMissing) {
          if (matchingCount >= (page - 1) * perPage && items.length < perPage) items.push(gallery);
          matchingCount++;
        }
      }
      candidatePage++;
    } while (seen.size < totalCandidates);
    if (seen.size !== totalCandidates) throw new Error('Gallery library changed while loading; please retry');
    found = { galleries: items, count: matchingCount };
  }
  return {
    items: found.galleries.map(gallery => ({
      id: gallery.id,
      title: gallery.title,
      cover: gallery.paths?.cover || null,
      folderPath: gallery.folder?.path || null,
      filePaths: (gallery.files || []).map(file => file.path).filter(Boolean),
      performers: gallery.performers.map(performer => ({
        id: performer.id, name: performer.name, disambiguation: performer.disambiguation || null,
        hasImage: Boolean(performer.image_path)
      })),
      performerCount: gallery.performers.length,
      imageCount: gallery.image_count
    })),
    total: found.count,
    page,
    perPage
  };
}

async function getGallery(graphql, galleryId) {
  const result = await graphql(`
    query GalleryForPerformerParsing($id: ID!) {
      findGallery(id: $id) { id title folder { path } files { path } }
    }
  `, { id: galleryId });
  if (!result?.findGallery) {
    const error = new Error('Gallery not found in Stash');
    error.status = 404;
    throw error;
  }
  return result.findGallery;
}

async function getGalleryDetails(graphql, galleryId) {
  const gallery = await getGallery(graphql, galleryId);
  return {
    id: gallery.id,
    title: gallery.title,
    folderPath: gallery.folder?.path || null,
    filePaths: (gallery.files || []).map(file => file.path).filter(Boolean)
  };
}

function galleryName(gallery) {
  if (gallery.title?.trim()) return gallery.title;
  for (const path of [...(gallery.files || []).map(file => file.path), gallery.folder?.path]) {
    const name = path?.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
    if (name) return name;
  }
  return '';
}

function normalizeName(value) {
  return (value || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
}

async function parseGalleryPerformers(graphql, galleryId) {
  const gallery = await getGallery(graphql, galleryId);
  const name = galleryName(gallery);
  const text = normalizeName(name);
  if (!text) return { galleryName: '', performers: [] };
  const performers = [];
  const seen = new Set();
  let page = 1;
  let total;
  do {
    const result = await graphql(`
      query GalleryPerformerCandidates($filter: FindFilterType!) {
        findPerformers(filter: $filter) { count performers { id name disambiguation alias_list } }
      }
    `, { filter: { page, per_page: 500, sort: 'id', direction: 'ASC' } });
    const found = result?.findPerformers;
    if (!found || !Number.isInteger(found.count) || !Array.isArray(found.performers) ||
        (total !== undefined && total !== found.count) ||
        (found.performers.length === 0 && performers.length < found.count)) {
      throw new Error('Stash did not return the full performer library');
    }
    total = found.count;
    for (const performer of found.performers) {
      if (!performer.id || seen.has(performer.id)) throw new Error('Performer library changed while loading; please retry');
      seen.add(performer.id);
      performers.push(performer);
    }
    page++;
  } while (performers.length < total);
  if (performers.length !== total) throw new Error('Performer library changed while loading; please retry');
  const matches = [];
  for (const performer of performers) {
    const terms = [performer.name, ...(performer.alias_list || [])];
    const matched = terms.find(term => {
      const normalized = normalizeName(term);
      return normalized && ` ${text} `.includes(` ${normalized} `);
    });
    if (matched) matches.push({
      id: performer.id, name: performer.name, disambiguation: performer.disambiguation || null,
      matchedAs: matched === performer.name ? null : matched
    });
  }
  matches.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { galleryName: name, performers: matches };
}

async function getGalleryImages(graphql, galleryId) {
  const images = [];
  const seen = new Set();
  let page = 1;
  let total;
  do {
    const result = await graphql(`
      query GalleryImagesForPerformers($filter: FindFilterType!, $imageFilter: ImageFilterType!) {
        findImages(filter: $filter, image_filter: $imageFilter) {
          count images { id title files { path } performers { id name disambiguation alias_list image_path } }
        }
      }
    `, {
      filter: { page, per_page: 250, sort: 'id', direction: 'ASC' },
      imageFilter: { galleries: { value: [galleryId], modifier: 'INCLUDES' } }
    });
    const found = result?.findImages;
    if (!found || !Number.isInteger(found.count) || !Array.isArray(found.images) ||
        (total !== undefined && total !== found.count) ||
        (found.images.length === 0 && images.length < found.count)) {
      throw new Error('Could not retrieve all gallery images; please retry');
    }
    total = found.count;
    for (const image of found.images) {
      if (!image.id || seen.has(image.id)) throw new Error('Gallery images changed while loading; please retry');
      seen.add(image.id);
      images.push(image);
    }
    page++;
  } while (images.length < total);
  if (images.length !== total) throw new Error('Gallery images changed while loading; please retry');
  return images;
}

async function addGalleryImagePerformers(graphql, prisma, galleryId, performerIds) {
  const gallery = await getGallery(graphql, galleryId);
  const selectedIds = [...new Set(performerIds)];
  for (const id of selectedIds) {
    const result = await graphql(`
      query GallerySelectedPerformer($id: ID!) { findPerformer(id: $id) { id } }
    `, { id });
    if (!result?.findPerformer || result.findPerformer.id !== id) {
      const error = new Error('A selected performer no longer exists in Stash');
      error.status = 400;
      throw error;
    }
  }

  const initialImages = await getGalleryImages(graphql, galleryId);
  const imageIds = initialImages.map(image => image.id);
  let updated = 0;
  for (let index = 0; index < imageIds.length; index += 100) {
    const ids = imageIds.slice(index, index + 100);
    try {
      const result = await graphql(`
        mutation AddGalleryImagePerformers($input: BulkImageUpdateInput!) {
          bulkImageUpdate(input: $input) { id performers { id } }
        }
      `, { input: { ids, performer_ids: { ids: selectedIds, mode: 'ADD' } } });
      const images = result?.bulkImageUpdate;
      const confirmed = new Map((images || []).map(image => [image.id, image]));
      if (confirmed.size !== ids.length || ids.some(id => {
        const performerSet = new Set(confirmed.get(id)?.performers?.map(performer => performer.id));
        return selectedIds.some(performerId => !performerSet.has(performerId));
      })) throw new Error('Stash did not confirm every image update');
    } catch (error) {
      throw new Error(`Stash confirmed ${updated} images before the update failed. Some images in the current batch may also have been updated; the local database was not updated. Retrying is safe. ${error.message}`);
    }
    updated += ids.length;
  }
  if (updated === 0) return { updated, cacheIncomplete: false };

  let verifiedImages;
  try {
    verifiedImages = await getGalleryImages(graphql, galleryId);
    const verified = new Map(verifiedImages.map(image => [image.id, image]));
    if (verified.size !== imageIds.length || imageIds.some(id => {
      const image = verified.get(id);
      if (!Array.isArray(image?.performers)) return true;
      const ids = new Set(image.performers.map(performer => performer.id));
      return selectedIds.some(performerId => !ids.has(performerId));
    })) {
      throw new Error('Stash did not retain the selected performers on every gallery image');
    }
  } catch (error) {
    throw new Error(`Stash reported updating ${updated} images, but the saved links could not be verified. The local database was not updated; retrying is safe. ${error.message}`);
  }

  let mirrored = 0;
  try {
    const performers = new Map();
    for (const image of verifiedImages) {
      for (const performer of image.performers) {
        if (!performer.id || typeof performer.name !== 'string') throw new Error('Stash returned incomplete performer details');
        performers.set(performer.id, performer);
      }
    }
    await prisma.$transaction([
      prisma.stashGallery.upsert({
        where: { id: galleryId },
        create: { id: galleryId, title: gallery.title || null, path: gallery.folder?.path || gallery.files?.[0]?.path || null },
        update: {}
      }),
      ...[...performers.values()].map(performer => prisma.stashPerformer.upsert({
        where: { id: performer.id },
        create: {
          id: performer.id, name: performer.name, disambiguation: performer.disambiguation || null,
          alias: performer.alias_list?.join(', ') || null, image: performer.image_path || null
        },
        update: {}
      }))
    ]);
    for (let index = 0; index < verifiedImages.length; index += 100) {
      const batch = verifiedImages.slice(index, index + 100);
      const operations = [];
      for (const image of batch) {
        operations.push(prisma.stashImage.upsert({
          where: { id: image.id },
          create: { id: image.id, galleryId, title: image.title || null, path: image.files?.[0]?.path || null },
          update: {}
        }));
        for (const performer of image.performers) {
          operations.push(prisma.stashImagePerformer.upsert({
            where: { imageId_performerId: { imageId: image.id, performerId: performer.id } },
            create: { imageId: image.id, performerId: performer.id }, update: {}
          }));
        }
      }
      await prisma.$transaction(operations);
      mirrored += batch.length;
    }
  } catch (error) {
    throw new Error(`Stash updated ${updated} images, but local database links were saved for only ${mirrored} images. Retry or sync Stash. ${error.message}`);
  }
  return { updated, cacheIncomplete: false };
}

module.exports = { listImages, listGalleries, getGalleryDetails, parseGalleryPerformers, addGalleryImagePerformers };
