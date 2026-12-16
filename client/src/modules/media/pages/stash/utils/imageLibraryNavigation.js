export const imageLibraryParams = [
  'imageView', 'gallery', 'imagePage', 'imagePerPage', 'imageSearch', 'imageMissing', 'galleryMissing'
];

export function readImageLibraryParams(params) {
  const rawPage = params.get('imagePage');
  const parsedPage = rawPage && /^\d+$/.test(rawPage) ? Number(rawPage) : 1;
  const page = Number.isSafeInteger(parsedPage) && parsedPage > 0 ? parsedPage : 1;
  const size = Number(params.get('imagePerPage'));
  const galleryId = params.get('gallery')?.trim() || null;
  return {
    view: galleryId || params.get('imageView') === 'galleries' ? 'galleries' : 'images',
    galleryId,
    page,
    perPage: [20, 40, 80, 100].includes(size) ? size : 40,
    search: params.get('imageSearch') || '',
    imageMissing: params.get('imageMissing') === 'true',
    galleryMissing: params.get('galleryMissing') === 'true'
  };
}

export function updateImageLibraryParams(params, updates) {
  const next = new URLSearchParams(params);
  for (const [key, value] of Object.entries(updates)) {
    if (value === null || value === undefined || value === '' || value === false) next.delete(key);
    else next.set(key, String(value));
  }
  return next;
}

export function clearImageLibraryParams(params) {
  const next = new URLSearchParams(params);
  imageLibraryParams.forEach(key => next.delete(key));
  return next;
}
