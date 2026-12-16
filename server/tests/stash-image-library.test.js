const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Prisma, PrismaClient } = require('@prisma/client');
const { listImages, listGalleries, parseGalleryPerformers, addGalleryImagePerformers } = require('../services/stashImageLibraryService');
const createRouter = require('../routes/stash/imageLibrary');

function memoryPrisma() {
  const galleries = new Map(), performers = new Map(), images = new Map(), links = new Map();
  const model = (table, key) => ({
    upsert: args => ({ table, key: key(args), create: args.create, update: args.update })
  });
  return {
    galleries, performers, images, links,
    stashGallery: model(galleries, args => args.where.id),
    stashPerformer: model(performers, args => args.where.id),
    stashImage: model(images, args => args.where.id),
    stashImagePerformer: model(links, args => `${args.where.imageId_performerId.imageId}:${args.where.imageId_performerId.performerId}`),
    async $transaction(operations) {
      for (const operation of operations) {
        const existing = operation.table.get(operation.key);
        operation.table.set(operation.key, existing ? { ...existing, ...operation.update } : { ...operation.create });
      }
    }
  };
}

test('image library requests all images and reports direct performer and multiple-gallery counts', async () => {
  let variables;
  const data = await listImages(async (query, input) => {
    variables = input;
    assert.match(query, /galleries \{ id \}/);
    assert.match(query, /files \{ path \}/);
    assert.match(query, /performers \{ id name disambiguation image_path \}/);
    return { findImages: { count: 43, images: [{
      id: '1', title: 'Image', paths: { thumbnail: 'https://stash/image/1/thumbnail' },
      files: [{ path: '/media/photo.jpg' }, { path: 'D:\\images\\photo.png' }],
      performers: [{ id: 'p', name: 'Performer', disambiguation: 'Studio', image_path: 'https://stash/performer/p/image' }],
      galleries: [{ id: 'g1' }, { id: 'g2' }]
    }] } };
  }, { page: 2, perPage: 40, search: '', missingPerformers: false });
  assert.deepEqual(variables.imageFilter, {});
  assert.equal(variables.filter.per_page, 40);
  assert.deepEqual(data, {
    items: [{ id: '1', title: 'Image', thumbnail: 'https://stash/image/1/thumbnail',
      filePaths: ['/media/photo.jpg', 'D:\\images\\photo.png'],
      performers: [{ id: 'p', name: 'Performer', disambiguation: 'Studio', hasImage: true }],
      performerCount: 1, galleryCount: 2 }],
    total: 43, page: 2, perPage: 40
  });
});

test('image and gallery filters combine pagination, search, missing performers and gallery membership', async () => {
  let input;
  const graphql = async (query, variables) => {
    input = variables;
    if (query.includes('LibraryImages')) return { findImages: { count: 0, images: [] } };
    assert.match(query, /folder \{ path \}/);
    assert.match(query, /files \{ path \}/);
    assert.match(query, /performers \{ id name disambiguation image_path \}/);
    return { findGalleries: { count: 1, galleries: [{
      id: 'g', title: 'Gallery', paths: { cover: 'cover' }, folder: { path: '/media/gallery' },
      files: [{ path: '/media/gallery.zip' }], performers: [{ id: 'p2', name: 'Other', image_path: null }], image_count: 7
    }] } };
  };
  await listImages(graphql, { page: 1, perPage: 20, search: 'portrait', missingPerformers: true, galleryId: 'g' });
  assert.deepEqual(input.imageFilter, {
    performer_count: { value: 0, modifier: 'EQUALS' },
    galleries: { value: ['g'], modifier: 'INCLUDES' }
  });
  assert.equal(input.filter.q, 'portrait');
  const galleries = await listGalleries(graphql, { page: 1, perPage: 80, search: '', missingPerformers: false });
  assert.deepEqual(input.galleryFilter, {});
  assert.deepEqual(galleries.items[0], { id: 'g', title: 'Gallery', cover: 'cover',
    folderPath: '/media/gallery', filePaths: ['/media/gallery.zip'],
    performers: [{ id: 'p2', name: 'Other', disambiguation: null, hasImage: false }], performerCount: 1, imageCount: 7 });
  await assert.rejects(listImages(async () => ({}), { page: 1, perPage: 40 }), /did not return the image library/);
});

test('gallery missing filter considers all images and paginates the filtered results', async () => {
  const galleries = Array.from({ length: 205 }, (_, index) => ({
    id: `g${index}`, title: index === 100 ? 'Special gallery' : `Gallery ${index}`,
    image_count: index === 3 ? 0 : 2, performers: [], files: [],
    missing: [1, 2, 100, 200].includes(index) ? 1 : 0
  }));
  galleries.push({ id: 'linked', title: 'Linked', image_count: 2, performers: [{ id: 'p' }], files: [], missing: 2 });
  const calls = [];
  const graphql = async (query, variables) => {
    calls.push({ query, variables });
    if (query.includes('LibraryGalleries')) {
      assert.deepEqual(variables.galleryFilter, { performer_count: { value: 0, modifier: 'EQUALS' } });
      assert.equal(variables.filter.sort, 'created_at');
      const candidates = galleries.filter(gallery => !gallery.performers.length &&
        (!variables.filter.q || gallery.title.includes(variables.filter.q)));
      const start = (variables.filter.page - 1) * variables.filter.per_page;
      return { findGalleries: { count: candidates.length, galleries: candidates.slice(start, start + variables.filter.per_page) } };
    }
    assert.match(query, /GalleryImagesMissingPerformers/);
    const result = {};
    for (const [key, filter] of Object.entries(variables)) {
      if (key === 'filter') continue;
      assert.deepEqual(filter.performer_count, { value: 0, modifier: 'EQUALS' });
      assert.equal(filter.galleries.modifier, 'INCLUDES');
      result[key] = { count: galleries.find(gallery => gallery.id === filter.galleries.value[0]).missing };
    }
    return result;
  };
  const result = await listGalleries(graphql, { page: 2, perPage: 2, search: '', missingPerformers: true });
  assert.deepEqual(result.items.map(item => item.id), ['g3', 'g100']);
  assert.equal(result.total, 5);
  assert.deepEqual(calls.filter(call => call.query.includes('LibraryGalleries')).map(call => call.variables.filter.page), [1, 2, 3]);
  assert.equal(calls.filter(call => call.query.includes('GalleryImagesMissingPerformers')).length, 3);

  const searched = await listGalleries(graphql, { page: 1, perPage: 2, search: 'Special', missingPerformers: true });
  assert.equal(searched.total, 1);
  assert.equal(searched.items[0].id, 'g100');
  const beyond = await listGalleries(graphql, { page: 4, perPage: 2, search: '', missingPerformers: true });
  assert.equal(beyond.total, 5);
  assert.deepEqual(beyond.items, []);
});

test('gallery missing filter rejects incomplete image counts or gallery pages', async () => {
  const gallery = { id: 'g1', image_count: 1, performers: [], files: [] };
  await assert.rejects(listGalleries(async query => query.includes('LibraryGalleries')
    ? { findGalleries: { count: 1, galleries: [gallery] } } : {},
  { page: 1, perPage: 40, search: '', missingPerformers: true }), /missing-performer image counts/);
  await assert.rejects(listGalleries(async query => query.includes('LibraryGalleries')
    ? { findGalleries: { count: 1, galleries: [] } } : {},
  { page: 1, perPage: 40, search: '', missingPerformers: true }), /Gallery library changed/);
});

test('parses existing performer names and aliases across all pages with word boundaries', async () => {
  const all = [
    { id: '1', name: 'Alex Smith', alias_list: [] },
    { id: '3', name: 'Lex', alias_list: [] },
    ...Array.from({ length: 498 }, (_, index) => ({ id: String(index + 4), name: `Unrelated ${index}`, alias_list: [] })),
    { id: '2', name: 'José Doe', alias_list: ['Joey D'], disambiguation: 'Studio' }
  ];
  const calls = [];
  const result = await parseGalleryPerformers(async (query, variables) => {
    if (query.includes('GalleryForPerformerParsing')) return {
      findGallery: { id: 'g1', title: '', folder: { path: '/gallery/Alex_Smith & JOEY-D/' }, files: [] }
    };
    calls.push(variables.filter.page);
    return { findPerformers: { count: all.length, performers: all.slice((variables.filter.page - 1) * 500, variables.filter.page * 500) } };
  }, 'g1');
  assert.deepEqual(calls, [1, 2]);
  assert.deepEqual(result, { galleryName: 'Alex_Smith & JOEY-D', performers: [
    { id: '1', name: 'Alex Smith', disambiguation: null, matchedAs: null },
    { id: '2', name: 'José Doe', disambiguation: 'Studio', matchedAs: 'Joey D' }
  ] });
  await assert.rejects(parseGalleryPerformers(async () => ({ findGallery: null }), 'missing'), /Gallery not found/);
});

test('links every gallery image in Stash and locally, including uncached records, without replacing existing links', async () => {
  const images = Array.from({ length: 251 }, (_, index) => ({
    id: String(index + 1), title: `Photo ${index + 1}`, files: [{ path: `/images/${index + 1}.jpg` }],
    performers: [{ id: 'existing', name: 'Existing performer' }]
  }));
  const mutations = [];
  const graphql = async (query, variables) => {
    if (query.includes('GalleryForPerformerParsing')) return { findGallery: { id: 'g1' } };
    if (query.includes('GallerySelectedPerformer')) return { findPerformer: { id: variables.id } };
    if (query.includes('GalleryImagesForPerformers')) {
      assert.deepEqual(variables.imageFilter, { galleries: { value: ['g1'], modifier: 'INCLUDES' } });
      const start = (variables.filter.page - 1) * variables.filter.per_page;
      return { findImages: { count: images.length, images: images.slice(start, start + variables.filter.per_page) } };
    }
    assert.match(query, /bulkImageUpdate/);
    mutations.push(variables.input);
    assert.equal(variables.input.performer_ids.mode, 'ADD');
    return { bulkImageUpdate: variables.input.ids.map(id => {
      const image = images.find(item => item.id === id);
      for (const performerId of variables.input.performer_ids.ids) {
        if (!image.performers.some(performer => performer.id === performerId)) {
          image.performers.push({ id: performerId, name: `Performer ${performerId}` });
        }
      }
      return image;
    }) };
  };
  const prisma = memoryPrisma();
  prisma.performers.set('p1', { id: 'p1', name: 'Locally edited name' });
  prisma.images.set('1', { id: '1', title: 'Local title', galleryId: 'other' });
  prisma.links.set('1:local', { imageId: '1', performerId: 'local' });
  const result = await addGalleryImagePerformers(graphql, prisma, 'g1', ['p1', 'p2', 'p1']);
  assert.deepEqual(result, { updated: 251, cacheIncomplete: false });
  assert.deepEqual(mutations.map(input => input.ids.length), [100, 100, 51]);
  assert.deepEqual(mutations[0].performer_ids.ids, ['p1', 'p2']);
  assert.equal(prisma.links.size, 754);
  assert.equal(prisma.galleries.has('g1'), true);
  assert.equal(prisma.images.get('2').galleryId, 'g1');
  assert.equal(prisma.images.get('2').path, '/images/2.jpg');
  assert.equal(prisma.images.get('1').galleryId, 'other');
  assert.equal(prisma.images.get('1').title, 'Local title');
  assert.equal(prisma.performers.get('p1').name, 'Locally edited name');
  assert.equal(prisma.performers.get('p2').name, 'Performer p2');
  assert.ok(prisma.links.has('1:local'));
  assert.ok(images.every(image => prisma.links.has(`${image.id}:p1`) && prisma.links.has(`${image.id}:p2`) && prisma.links.has(`${image.id}:existing`)));
  assert.ok(images.every(image => image.performers.some(performer => performer.id === 'existing')));
  assert.ok(images.every(image => image.performers.some(performer => performer.id === 'p1')));
  await addGalleryImagePerformers(graphql, prisma, 'g1', ['p1', 'p2']);
  assert.equal(prisma.links.size, 754);
});

test('persists gallery image performer links with real Prisma foreign keys and idempotent retries', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'stash-image-links-'));
  const prisma = new PrismaClient({ datasources: { db: { url: `file:${path.join(directory, 'test.db')}` } } });
  t.after(async () => { await prisma.$disconnect(); await fs.rm(directory, { recursive: true, force: true }); });
  for (const name of ['StashGallery', 'StashPerformer', 'StashImage', 'StashImagePerformer']) {
    const model = Prisma.dmmf.datamodel.models.find(item => item.name === name);
    const columns = model.fields.filter(field => field.kind === 'scalar').map(field => {
      const type = { String: 'TEXT', Boolean: 'INTEGER', Int: 'INTEGER', DateTime: 'DATETIME' }[field.type];
      assert.ok(type, `Unexpected field type ${field.type}`);
      const defaultValue = field.hasDefaultValue
        ? field.type === 'DateTime' ? ' DEFAULT CURRENT_TIMESTAMP' : ` DEFAULT ${Number(field.default)}`
        : '';
      return `"${field.name}" ${type}${field.isId ? ' PRIMARY KEY' : ''}${field.isRequired ? ' NOT NULL' : ''}${defaultValue}`;
    });
    if (model.primaryKey) columns.push(`PRIMARY KEY (${model.primaryKey.fields.map(field => `"${field}"`).join(', ')})`);
    if (name === 'StashImage') columns.push('FOREIGN KEY ("galleryId") REFERENCES "StashGallery" ("id")');
    if (name === 'StashImagePerformer') {
      columns.push('FOREIGN KEY ("imageId") REFERENCES "StashImage" ("id")');
      columns.push('FOREIGN KEY ("performerId") REFERENCES "StashPerformer" ("id")');
    }
    await prisma.$executeRawUnsafe(`CREATE TABLE "${model.dbName || name}" (${columns.join(', ')})`);
  }
  const images = [
    { id: 'i1', title: 'Image one', files: [{ path: '/gallery/one.jpg' }], performers: [{ id: 'old', name: 'Existing' }] },
    { id: 'i2', title: 'Image two', files: [{ path: '/gallery/two.jpg' }], performers: [] }
  ];
  const graphql = async (query, variables) => {
    if (query.includes('GalleryForPerformerParsing')) return { findGallery: { id: 'g', title: 'Gallery', folder: { path: '/gallery' } } };
    if (query.includes('GallerySelectedPerformer')) return { findPerformer: { id: variables.id } };
    if (query.includes('GalleryImagesForPerformers')) return { findImages: { count: images.length, images } };
    for (const image of images) {
      if (!image.performers.some(performer => performer.id === 'new')) image.performers.push({ id: 'new', name: 'New' });
    }
    return { bulkImageUpdate: images };
  };
  await addGalleryImagePerformers(graphql, prisma, 'g', ['new']);
  await addGalleryImagePerformers(graphql, prisma, 'g', ['new']);
  const links = await prisma.stashImagePerformer.findMany({ orderBy: [{ imageId: 'asc' }, { performerId: 'asc' }] });
  assert.deepEqual(links, [
    { imageId: 'i1', performerId: 'new' }, { imageId: 'i1', performerId: 'old' }, { imageId: 'i2', performerId: 'new' }
  ]);
  assert.equal((await prisma.stashImage.findUnique({ where: { id: 'i2' } })).galleryId, 'g');
  assert.equal((await prisma.stashPerformer.findUnique({ where: { id: 'new' } })).name, 'New');
});

test('reports missing performers, incomplete results, and partial updates without claiming success', async () => {
  const prisma = memoryPrisma();
  const graphql = async (query, variables) => {
    if (query.includes('GalleryForPerformerParsing')) return { findGallery: { id: 'g' } };
    if (query.includes('GallerySelectedPerformer')) return { findPerformer: variables.id === 'p1' ? { id: 'p1' } : null };
    if (query.includes('GalleryImagesForPerformers')) return { findImages: { count: 101, images: Array.from({ length: 101 }, (_, i) => ({ id: String(i) })) } };
    if (variables.input.ids.includes('100')) throw new Error('Stash unavailable');
    return { bulkImageUpdate: variables.input.ids.map(id => ({ id, performers: [{ id: 'p1' }] })) };
  };
  await assert.rejects(addGalleryImagePerformers(graphql, prisma, 'g', ['missing']), /no longer exists/);
  await assert.rejects(addGalleryImagePerformers(graphql, prisma, 'g', ['p1']), /confirmed 100 images.*retrying is safe/i);
  await assert.rejects(parseGalleryPerformers(async query => query.includes('GalleryForPerformerParsing')
    ? { findGallery: { title: 'Name' } } : { findPerformers: { count: 1, performers: [] } }, 'g'), /full performer library/);
  await assert.rejects(addGalleryImagePerformers(async (query, variables) => {
    if (query.includes('GalleryForPerformerParsing')) return { findGallery: { id: 'g' } };
    if (query.includes('GallerySelectedPerformer')) return { findPerformer: { id: 'p1' } };
    if (query.includes('GalleryImagesForPerformers')) return { findImages: { count: 1, images: [{ id: 'i1' }] } };
    return { bulkImageUpdate: [{ id: variables.input.ids[0], performers: [] }] };
  }, prisma, 'g', ['p1']), /did not confirm every image update/);
  const cacheFailure = { ...prisma, $transaction: async () => { throw new Error('database offline'); } };
  await assert.rejects(addGalleryImagePerformers(async query => {
    if (query.includes('GalleryForPerformerParsing')) return { findGallery: { id: 'g' } };
    if (query.includes('GallerySelectedPerformer')) return { findPerformer: { id: 'p1' } };
    if (query.includes('GalleryImagesForPerformers')) return { findImages: { count: 1, images: [{ id: 'i1', performers: [{ id: 'p1', name: 'Name' }] }] } };
    return { bulkImageUpdate: [{ id: 'i1', performers: [{ id: 'p1' }] }] };
  }, cacheFailure, 'g', ['p1']), /Stash updated 1 images.*local database links were saved for only 0 images/);
  await assert.rejects(addGalleryImagePerformers(async query => {
    if (query.includes('GalleryForPerformerParsing')) return { findGallery: { id: 'g' } };
    if (query.includes('GallerySelectedPerformer')) return { findPerformer: { id: 'p1' } };
    if (query.includes('GalleryImagesForPerformers')) return { findImages: { count: 1, images: [{ id: 'i1', performers: [] }] } };
    return { bulkImageUpdate: [{ id: 'i1', performers: [{ id: 'p1' }] }] };
  }, prisma, 'g', ['p1']), /saved links could not be verified.*did not retain/);
  assert.equal(prisma.links.size, 0);
});

test('gallery performer routes parse and apply selected performers', async t => {
  const calls = [];
  const graphql = async (query, variables) => {
    calls.push(query);
    if (query.includes('GalleryForPerformerParsing')) return { findGallery: variables.id === 'missing' ? null : {
      id: 'g', title: 'Alex Smith', folder: { path: '/gallery' }, files: [{ path: '/gallery.zip' }]
    } };
    if (query.includes('GalleryPerformerCandidates')) return {
      findPerformers: { count: 1, performers: [{ id: 'p', name: 'Alex Smith', alias_list: [] }] }
    };
    if (query.includes('GallerySelectedPerformer')) return { findPerformer: { id: variables.id } };
    if (query.includes('GalleryImagesForPerformers')) return { findImages: { count: 1, images: [{ id: 'i', performers: [{ id: 'p', name: 'Alex Smith' }] }] } };
    return { bulkImageUpdate: [{ id: 'i', performers: [{ id: 'p' }] }] };
  };
  const prisma = memoryPrisma();
  const app = express();
  app.use(express.json());
  app.use('/library', createRouter(async () => graphql, prisma));
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/library/galleries/g`;
  let response = await fetch(base);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data, {
    id: 'g', title: 'Alex Smith', folderPath: '/gallery', filePaths: ['/gallery.zip']
  });
  response = await fetch(`http://127.0.0.1:${server.address().port}/library/galleries/missing`);
  assert.equal(response.status, 404);
  response = await fetch(`${base}/parse-performers`, { method: 'POST' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.performers[0].id, 'p');
  response = await fetch(`${base}/image-performers`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ performerIds: ['p'] })
  });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data, { updated: 1, cacheIncomplete: false });
  assert.deepEqual([...prisma.links.values()], [{ imageId: 'i', performerId: 'p' }]);
  assert.ok(calls.some(query => query.includes('bulkImageUpdate')));
});

test('library routes validate parameters, default to 40 and surface unavailable Stash', async t => {
  let variables;
  const app = express();
  app.use(express.json());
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
  response = await fetch(`${base}/library/galleries/g/image-performers`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ performerIds: [] })
  });
  assert.equal(response.status, 400);
});
