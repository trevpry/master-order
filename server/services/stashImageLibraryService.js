async function listImages(graphql, { page, perPage, search, missingPerformers, galleryId }) {
  const imageFilter = {};
  if (missingPerformers) imageFilter.performer_count = { value: 0, modifier: 'EQUALS' };
  if (galleryId) imageFilter.galleries = { value: [galleryId], modifier: 'INCLUDES' };

  const result = await graphql(`
    query LibraryImages($filter: FindFilterType!, $imageFilter: ImageFilterType!) {
      findImages(filter: $filter, image_filter: $imageFilter) {
        count
        images { id title paths { thumbnail } performers { id } galleries { id } }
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
  const result = await graphql(`
    query LibraryGalleries($filter: FindFilterType!, $galleryFilter: GalleryFilterType!) {
      findGalleries(filter: $filter, gallery_filter: $galleryFilter) {
        count
        galleries { id title image_count paths { cover } performers { id } }
      }
    }
  `, {
    filter: { page, per_page: perPage, sort: 'created_at', direction: 'DESC', ...(search ? { q: search } : {}) },
    galleryFilter
  });
  const found = result?.findGalleries;
  if (!found || !Number.isInteger(found.count) || !Array.isArray(found.galleries)) {
    throw new Error('Stash did not return the gallery library');
  }
  return {
    items: found.galleries.map(gallery => ({
      id: gallery.id,
      title: gallery.title,
      cover: gallery.paths?.cover || null,
      performerCount: gallery.performers.length,
      imageCount: gallery.image_count
    })),
    total: found.count,
    page,
    perPage
  };
}

module.exports = { listImages, listGalleries };
