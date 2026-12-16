const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { listImages, listGalleries } = require('../services/stashImageLibraryService');
const createRouter = require('../routes/stash/imageLibrary');

test('image library requests all images and reports direct performer and multiple-gallery counts', async () => {
  let variables;
  const data = await listImages(async (query, input) => {
    variables = input;
    assert.match(query, /galleries \{ id \}/);
    return { findImages: { count: 43, images: [{
      id: '1', title: 'Image', paths: { thumbnail: 'https://stash/image/1/thumbnail' },
      performers: [{ id: 'p' }], galleries: [{ id: 'g1' }, { id: 'g2' }]
    }] } };
  }, { page: 2, perPage: 40, search: '', missingPerformers: false });
  assert.deepEqual(variables.imageFilter, {});
  assert.equal(variables.filter.per_page, 40);
  assert.deepEqual(data, {
    items: [{ id: '1', title: 'Image', thumbnail: 'https://stash/image/1/thumbnail', performerCount: 1, galleryCount: 2 }],
    total: 43, page: 2, perPage: 40
  });
});

test('image and gallery filters combine pagination, search, missing performers and gallery membership', async () => {
  let input;
  const graphql = async (query, variables) => {
    input = variables;
    if (query.includes('LibraryImages')) return { findImages: { count: 0, images: [] } };
    return { findGalleries: { count: 1, galleries: [{
      id: 'g', title: 'Gallery', paths: { cover: 'cover' }, performers: [], image_count: 7
    }] } };
  };
  await listImages(graphql, { page: 1, perPage: 20, search: 'portrait', missingPerformers: true, galleryId: 'g' });
  assert.deepEqual(input.imageFilter, {
    performer_count: { value: 0, modifier: 'EQUALS' },
    galleries: { value: ['g'], modifier: 'INCLUDES' }
  });
  assert.equal(input.filter.q, 'portrait');
  const galleries = await listGalleries(graphql, { page: 1, perPage: 80, search: '', missingPerformers: true });
  assert.deepEqual(input.galleryFilter, { performer_count: { value: 0, modifier: 'EQUALS' } });
  assert.deepEqual(galleries.items[0], { id: 'g', title: 'Gallery', cover: 'cover', performerCount: 0, imageCount: 7 });
  await assert.rejects(listImages(async () => ({}), { page: 1, perPage: 40 }), /did not return the image library/);
});

test('library routes validate parameters, default to 40 and surface unavailable Stash', async t => {
  let variables;
  const app = express();
  app.use('/library', createRouter(async () => async (query, input) => {
    variables = input;
    return { findImages: { count: 0, images: [] } };
  }));
  app.use('/unavailable', createRouter(async () => null));
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  let response = await fetch(`${base}/library/images`);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.perPage, 40);
  assert.equal(variables.filter.per_page, 40);
  response = await fetch(`${base}/library/images?page=0&perPage=101`);
  assert.equal(response.status, 400);
  response = await fetch(`${base}/library/galleries?galleryId=1`);
  assert.equal(response.status, 400);
  response = await fetch(`${base}/unavailable/images`);
  assert.equal(response.status, 503);
});
