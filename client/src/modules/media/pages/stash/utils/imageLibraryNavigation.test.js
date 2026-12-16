import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryRouter } from 'react-router-dom';
import { clearImageLibraryParams, readImageLibraryParams, updateImageLibraryParams } from './imageLibraryNavigation.js';

test('reads image navigation state and safely falls back for invalid values', () => {
  const params = new URLSearchParams('tab=images&imageView=galleries&gallery=g%201&imagePage=3&imagePerPage=80&imageSearch=two+words&imageMissing=true&galleryMissing=true');
  assert.deepEqual(readImageLibraryParams(params), {
    view: 'galleries', galleryId: 'g 1', page: 3, perPage: 80, search: 'two words',
    imageMissing: true, galleryMissing: true
  });
  assert.deepEqual(readImageLibraryParams(new URLSearchParams('imagePage=-1&imagePerPage=999&imageMissing=no')), {
    view: 'images', galleryId: null, page: 1, perPage: 40, search: '', imageMissing: false, galleryMissing: false
  });
  assert.equal(readImageLibraryParams(new URLSearchParams('imagePage=999999999999999999999')).page, 1);
});

test('history restores gallery, page, search and filters on back, forward and reload', async () => {
  const router = createMemoryRouter([{ path: '/media/stash', element: null }], {
    initialEntries: ['/media/stash?tab=images&imageView=galleries&imagePage=3&imageSearch=John&galleryMissing=true&imagePerPage=20']
  });
  const listing = router.state.location.search;
  const open = updateImageLibraryParams(new URLSearchParams(listing), {
    gallery: 'g/1', imagePage: null, imageSearch: null
  });
  await router.navigate({ search: `?${open}` }, { state: { imageGalleryReturn: listing } });
  assert.equal(readImageLibraryParams(new URLSearchParams(router.state.location.search)).galleryId, 'g/1');
  const galleryPage = updateImageLibraryParams(new URLSearchParams(router.state.location.search), {
    imagePage: 2, imageMissing: true
  });
  await router.navigate({ search: `?${galleryPage}` }, { state: router.state.location.state });

  const refreshed = readImageLibraryParams(new URLSearchParams(router.state.location.search));
  assert.equal(refreshed.galleryId, 'g/1');
  assert.equal(refreshed.page, 2);
  assert.equal(refreshed.perPage, 20);
  assert.equal(refreshed.imageMissing, true);
  assert.equal(router.state.location.state.imageGalleryReturn, listing);
  await router.navigate(-1);
  assert.equal(readImageLibraryParams(new URLSearchParams(router.state.location.search)).page, 1);
  await router.navigate(-1);
  const restored = readImageLibraryParams(new URLSearchParams(router.state.location.search));
  assert.equal(restored.galleryId, null);
  assert.equal(restored.page, 3);
  assert.equal(restored.search, 'John');
  assert.equal(restored.galleryMissing, true);
  await router.navigate(1);
  await router.navigate(1);
  assert.deepEqual(readImageLibraryParams(new URLSearchParams(router.state.location.search)), refreshed);
  router.dispose();
});

test('clearing image navigation preserves unrelated parameters', () => {
  const params = new URLSearchParams('tab=images&imagePage=2&gallery=g&imageSearch=name&other=keep');
  const next = clearImageLibraryParams(params);
  assert.equal(next.toString(), 'tab=images&other=keep');
  assert.equal(params.get('gallery'), 'g');
});
