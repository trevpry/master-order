const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const sharp = require('sharp');

async function fixture(t, { failScan = false, failTag = false, noLibrary = false } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'performer-images-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const source = readFileSync(path.join(__dirname, '..', 'services', 'stashPerformerImageService.js'), 'utf8');
  const pixels = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ffffff' } }).png().toBuffer();
  const calls = [], images = new Map(), localImages = new Map(), links = [];
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, exports: module.exports, URL, Buffer,
    require: name => {
      if (name === 'axios') return { get: async url => { calls.push(['download', url]); return { data: pixels }; } };
      if (name === './groupSceneSplitService') return {
        stashPathToLocal: () => directory,
        waitForStashJob: async () => { if (failScan) throw new Error('Image scan failed'); }
      };
      return require(name);
    }
  });
  const prisma = {
    stashImage: {
      upsert: async ({ create, update }) => localImages.set(create.id, localImages.has(create.id) ? update : create)
    },
    stashImagePerformer: { upsert: async ({ create }) => links.push(create) }
  };
  const graphql = async (query, variables) => {
    if (query.includes('PerformerImageLibrary')) return {
      configuration: { general: { stashes: noLibrary ? [] : [{ path: '/library', excludeImage: false }] } }
    };
    if (query.includes('PerformerImageByPath')) return {
      findImages: { images: images.has(variables.path) ? [images.get(variables.path)] : [] }
    };
    if (query.includes('ScanPerformerImage')) {
      const filePath = variables.input.paths[0];
      calls.push(['scan', filePath]);
      images.set(filePath, {
        id: String(images.size + 1), title: 'Image', files: [{ path: filePath }],
        performers: [{ id: 'existing-performer' }], urls: ['https://existing.example/source']
      });
      return { metadataScan: 'job-1' };
    }
    if (query.includes('TagPerformerImage')) {
      if (failTag) return { imageUpdate: null };
      const input = variables.input;
      calls.push(['tag', input]);
      const image = [...images.values()].find(image => image.id === input.id);
      image.performers = input.performer_ids.map(id => ({ id }));
      image.urls = input.urls;
      return { imageUpdate: image };
    }
    throw new Error(`Unexpected operation: ${query}`);
  };
  return { ...module.exports, prisma, graphql, performerId: 'performer-1', calls, images, localImages, links, directory };
}

test('imports every selected image, tags in Stash and locally, and reuses files on retry', async t => {
  const state = await fixture(t);
  const sources = ['https://images.example/main.png', 'https://images.example/extra.png'];
  const imported = await state.importPerformerImages({ ...state, images: [...sources, sources[0]] });
  assert.equal(imported.length, 2);
  assert.equal(state.localImages.size, 2);
  assert.equal(state.links.length, 2);
  assert.ok(state.links.every(link => link.performerId === state.performerId));
  for (const image of state.images.values()) {
    assert.deepEqual(Array.from(image.performers, performer => performer.id), ['existing-performer', state.performerId]);
    assert.equal(image.urls[0], 'https://existing.example/source');
  }
  const files = await fs.readdir(path.join(state.directory, 'performer-images'));
  assert.equal(files.length, 2);
  assert.ok(files.every(file => file.endsWith('.jpg')));
  const metadata = await sharp(path.join(state.directory, 'performer-images', files[0])).metadata();
  assert.equal(metadata.format, 'jpeg');

  await state.importPerformerImages({ ...state, images: sources });
  assert.equal(state.calls.filter(([kind]) => kind === 'download').length, 2);
  assert.equal(state.calls.filter(([kind]) => kind === 'scan').length, 2);
  assert.equal(state.localImages.size, 2);
});

test('normalizes proxied and data images and rejects unsupported sources before writing', async t => {
  const state = await fixture(t);
  assert.deepEqual(Array.from(state.normalizeImageSources([
    '/api/stash/gevi-image-proxy?url=https%3A%2F%2Fimages.example%2Fone.jpg',
    'https://images.example/one.jpg', ' '
  ])), ['https://images.example/one.jpg']);
  for (const invalid of [null, [null], ['file:///private.jpg'], ['javascript:alert(1)']]) {
    await assert.rejects(state.importPerformerImages({ ...state, images: invalid }));
  }
  assert.deepEqual(state.calls, []);
  const data = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#ffffff' } }).png().toBuffer();
  await state.importPerformerImages({ ...state, images: [`data:image/png;base64,${data.toString('base64')}`] });
  assert.equal(state.localImages.size, 1);
  assert.equal(state.calls.filter(([kind]) => kind === 'download').length, 0);
});

test('reports unavailable libraries, scan failures and unconfirmed tags without mirroring success', async t => {
  for (const options of [{ noLibrary: true }, { failScan: true }, { failTag: true }]) {
    const state = await fixture(t, options);
    await assert.rejects(state.importPerformerImages({ ...state, images: ['https://images.example/one.jpg'] }),
      /No writable image-enabled|Image scan failed|did not confirm performer tagging/);
    assert.equal(state.localImages.size, 0);
    assert.equal(state.links.length, 0);
  }
});

test('gallery requests include all tagged images with server-side pagination, not just standalone images', async t => {
  const state = await fixture(t);
  let sent;
  const result = await state.getPerformerImages({
    performerId: 'performer-1', page: 2, perPage: 40,
    graphql: async (query, variables) => {
      assert.match(query, /image_filter: \{ performers:/);
      assert.doesNotMatch(query, /galleryId|is_missing|galleries:/);
      sent = variables;
      return { findImages: { count: 45, images: [{ id: 'gallery-image' }] } };
    }
  });
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), { performerId: ['performer-1'], page: 2, perPage: 40 });
  assert.equal(result.count, 45);
  assert.equal(result.images[0].id, 'gallery-image');
});

const clientRequire = createRequire(path.join(__dirname, '..', '..', 'client', 'package.json'));
const { transformSync } = clientRequire('esbuild');
const componentPath = name => path.join(__dirname, '..', '..', 'client', 'src', 'modules', 'media', 'pages', 'stash', 'components', name);

function component(name, props, dependencies = {}) {
  const module = { exports: {} }, states = [];
  let hook = 0;
  const jsx = (type, props) => ({ type, props });
  const compiled = transformSync(readFileSync(componentPath(name), 'utf8'),
    { loader: 'jsx', format: 'cjs', jsx: 'automatic' }).code;
  vm.runInNewContext(compiled, {
    module, exports: module.exports,
    require: name => {
      if (name === 'react') return {
        useId: () => 'image-picker',
        useState: initial => {
          const index = hook++;
          if (!(index in states)) states[index] = initial;
          return [states[index], value => { states[index] = typeof value === 'function' ? value(states[index]) : value; }];
        },
        useRef: initial => {
          const index = hook++;
          if (!(index in states)) states[index] = { current: initial };
          return states[index];
        }
      };
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (name in dependencies) return dependencies[name];
      throw new Error(`Unexpected dependency ${name}`);
    }
  });
  const nodes = node => {
    if (!node || typeof node !== 'object') return [];
    if (Array.isArray(node)) return node.flatMap(nodes);
    return [node, ...nodes(node.props?.children)];
  };
  return {
    find(predicate) {
      hook = 0;
      const found = nodes(module.exports.default(props)).find(predicate);
      assert.ok(found, 'Expected image selection control');
      return found;
    }
  };
}

test('image picker supports selecting extras and changing the main portrait without losing selections', () => {
  const props = {
    images: [{ url: 'main' }, { url: 'extra' }], mainImage: 'main', additionalImages: [],
    onMainImageChange: value => { props.mainImage = value; },
    onAdditionalImagesChange: value => { props.additionalImages = value; }
  };
  const picker = component('PerformerImagePicker.jsx', props);
  picker.find(node => node.type === 'input' && node.props.type === 'checkbox' && !node.props.disabled).props.onChange();
  assert.deepEqual(Array.from(props.additionalImages), ['extra']);
  picker.find(node => node.type === 'label' && node.props.children?.[1] === 'Main image' &&
    !node.props.children[0].props.checked).props.children[0].props.onChange();
  assert.equal(props.mainImage, 'extra');
  assert.deepEqual(Array.from(props.additionalImages), ['main']);
  picker.find(node => node.type === 'label' && node.props.children?.[1] === 'Keep existing main image')
    .props.children[0].props.onChange();
  assert.equal(props.mainImage, null);
  assert.deepEqual(Array.from(props.additionalImages).sort(), ['extra', 'main']);
});

test('Scrape All can import extra images while explicitly keeping the existing main portrait', () => {
  let applied;
  const modal = component('PerformerScrapeAllReviewModal.jsx', {
    isOpen: true, onClose() {}, performerData: { name: 'Performer', image: 'current' },
    sources: [{ id: 'source', name: 'Source', hasResults: true,
      results: [{ name: 'Performer', images: ['main', 'extra'] }] }],
    onApply: (...args) => { applied = args; }
  }, { './PerformerImagePicker': 'ImagePicker' });
  const next = () => modal.find(node => node.type === 'button' && node.props.children === 'Next →').props.onClick();
  next();
  next();
  const picker = modal.find(node => node.type === 'ImagePicker');
  picker.props.onAdditionalImagesChange(['extra']);
  picker.props.onMainImageChange(null);
  modal.find(node => node.type === 'button' && node.props.children === 'Apply Scrape').props.onClick();
  assert.equal(applied[0].image, null);
  assert.equal(applied[1], null);
  assert.deepEqual(Array.from(applied[2]), ['extra']);
});

test('individual and Scrape All apply handlers send all selected images separately from the main portrait', async () => {
  const source = readFileSync(path.join(componentPath('..'), 'PerformerDetail.jsx'), 'utf8');
  for (const mainImage of ['https://images.example/main.jpg', null]) {
    for (const all of [false, true]) {
      let payload;
      const context = {
        id: 'performer-1', config: { apiBaseUrl: '' }, selectedImage: mainImage,
        additionalImages: ['https://images.example/extra.jpg'], acceptedFields: {},
        scrapeData: { scraped: { name: 'Performer' } },
        console: { log() {}, warn() {}, error() {} },
        setIsApplyingScrape() {}, setShowScrapeAllModal() {}, setShowScrapeReviewModal() {},
        setScrapeData() {}, setSelectedImage() {}, setAcceptedFields() {},
        toast: { success() {}, error(message) { assert.fail(message); } },
        alert: message => assert.fail(message), fetchPerformer: async () => {},
        fetch: async (url, options) => {
          assert.equal(url, '/api/stash/performers/performer-1');
          payload = JSON.parse(options.body);
          return { ok: true, json: async () => ({ success: true }) };
        }
      };
      vm.createContext(context);
      const start = source.indexOf(all ? '  const handleApplyScrapeAll = async' : '  const handleApplyScrape = async');
      const end = source.indexOf(all ? '  // Handle GEVI search button click' : '  // Handle merging current performer', start);
      assert.ok(start > 0 && end > start);
      const invocation = all
        ? `handleApplyScrapeAll({ name: 'Performer', image: null }, selectedImage, additionalImages);`
        : 'handleApplyScrape();';
      await vm.runInContext(source.slice(start, end) + invocation, context);
      assert.equal(payload.image, mainImage || undefined);
      assert.deepEqual(payload.imageUrls, [mainImage, 'https://images.example/extra.jpg'].filter(Boolean));
    }
  }
});

test('performer update route imports images once without replacing the chosen portrait with extras', async () => {
  const source = readFileSync(path.join(__dirname, '..', 'routes', 'stash.js'), 'utf8');
  let handler, imported, response;
  const mutations = [];
  const syncService = {
    ensureConfigLoaded: async () => {},
    makeGraphQLRequest: async (query, variables) => {
      if (query.includes('query FindPerformer(')) return { findPerformer: { urls: [], alias_list: [] } };
      if (query.includes('mutation PerformerUpdate(')) {
        mutations.push(variables.input);
        return { performerUpdate: { id: 'p1', name: 'Performer', image_path: '/portrait', tags: [] } };
      }
      throw new Error('Unexpected request');
    }
  };
  const context = {
    router: { put: (route, callback) => { handler = callback; } }, asyncHandler: callback => callback,
    stashSyncService: syncService, getActiveSyncService: () => syncService,
    normalizeImageSources: images => images,
    importPerformerImages: async args => { imported = args; return ['image-1', 'image-2']; },
    prisma: {
      stashPerformer: { findUnique: async () => ({ id: 'p1', name: 'Performer' }), update: async () => ({ id: 'p1' }) },
      stashPerformerTag: { deleteMany: async () => {} }
    },
    console: { log() {}, warn() {}, error() {} },
    sendSuccess: (res, data) => { response = data; },
    sendServerError: (res, error) => assert.fail(error),
    sendBadRequest: (res, error) => assert.fail(error)
  };
  vm.createContext(context);
  vm.runInContext(source.slice(
    source.indexOf("// PUT /api/stash/performers/:id -"),
    source.indexOf("// DELETE /api/stash/performers/:id -")
  ), context);
  await handler({ params: { id: 'p1' }, body: {
    image: 'https://images.example/main.jpg',
    imageUrls: ['https://images.example/main.jpg', 'https://images.example/extra.jpg']
  } }, {});
  assert.equal(mutations.length, 1);
  assert.equal(mutations[0].image, 'https://images.example/main.jpg');
  assert.equal(imported.performerId, 'p1');
  assert.deepEqual(imported.images, ['https://images.example/main.jpg', 'https://images.example/extra.jpg']);
  assert.deepEqual(response.importedImageIds, ['image-1', 'image-2']);
});
