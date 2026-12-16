const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const sharp = require('sharp');

async function fixture(t, { failScan = false, failTag = false, noLibrary = false, restrictivePermissions = false } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'performer-images-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const source = readFileSync(path.join(__dirname, '..', 'services', 'stashPerformerImageService.js'), 'utf8');
  const pixels = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ffffff' } }).png().toBuffer();
  const calls = [], images = new Map(), localImages = new Map(), links = [], modes = new Map();
  const managedFs = {
    ...fs,
    mkdir: async (directory, options) => {
      await fs.mkdir(directory, options);
      if (!modes.has(directory)) modes.set(directory, 0o700);
    },
    writeFile: async (file, data, options) => {
      await fs.writeFile(file, data, options);
      modes.set(file, 0o600);
    },
    rename: async (from, to) => {
      await fs.rename(from, to);
      modes.set(to, modes.get(from));
      modes.delete(from);
    },
    chmod: async (file, mode) => {
      await fs.chmod(file, mode);
      modes.set(file, mode);
      calls.push(['chmod', file, mode]);
    }
  };
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, exports: module.exports, URL, Buffer,
    require: name => {
      if (name === 'fs/promises') return managedFs;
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
      if (restrictivePermissions) {
        const importDirectory = path.join(directory, 'performer-images');
        const localPath = path.join(importDirectory, path.posix.basename(filePath));
        if ((modes.get(importDirectory) & 0o005) !== 0o005 || !(modes.get(localPath) & 0o004)) {
          calls.push(['permission-denied', filePath]);
          return { metadataScan: 'job-1' };
        }
      }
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
  return { ...module.exports, prisma, graphql, performerId: 'performer-1', calls, images, localImages, links, directory, modes };
}

test('makes private import directories and files readable by Stash, including on retry', async t => {
  const state = await fixture(t, { restrictivePermissions: true });
  const source = 'https://images.example/main.png';
  await state.importPerformerImages({ ...state, images: [source] });
  assert.equal(state.localImages.size, 1);
  assert.equal(state.calls.filter(([kind]) => kind === 'permission-denied').length, 0);

  const importDirectory = path.join(state.directory, 'performer-images');
  const filename = (await fs.readdir(importDirectory))[0];
  const localPath = path.join(importDirectory, filename);
  state.modes.set(importDirectory, 0o700);
  state.modes.set(localPath, 0o600);
  state.images.clear();
  await state.importPerformerImages({ ...state, images: [source] });
  assert.equal(state.modes.get(importDirectory), 0o755);
  assert.equal(state.modes.get(localPath), 0o644);
  assert.equal(state.calls.filter(([kind]) => kind === 'download').length, 1);
  assert.equal(state.calls.filter(([kind]) => kind === 'permission-denied').length, 0);
  assert.ok(state.calls.filter(([kind]) => kind === 'chmod').every(([, target]) =>
    target === importDirectory || target === localPath), 'Only managed imports may have permissions changed');
});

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

function component(name, props, dependencies = {}, { exportName = 'default', globals = {} } = {}) {
  const module = { exports: {} }, states = [];
  const effects = [];
  let hook = 0;
  const jsx = (type, props) => ({ type, props });
  const compiled = transformSync(readFileSync(componentPath(name), 'utf8'),
    { loader: 'jsx', format: 'cjs', jsx: 'automatic' }).code;
  vm.runInNewContext(compiled, {
    module, exports: module.exports, AbortController, URLSearchParams, ...globals,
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
        },
        useEffect: (callback, deps) => {
          const index = hook++;
          const previous = states[index];
          if (!previous || deps.some((value, i) => value !== previous.deps[i])) {
            effects.push(() => {
              previous?.cleanup?.();
              states[index] = { deps, cleanup: callback() };
            });
          }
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
  const render = () => {
    hook = 0;
    const tree = nodes(module.exports[exportName](props));
    for (const node of tree) {
      if (node.type === 'dialog' && node.props.ref && !node.props.ref.current) {
        node.props.ref.current = { open: false, showModal() { this.open = true; } };
      }
    }
    effects.splice(0).forEach(effect => effect());
    return tree;
  };
  return {
    all: render,
    find(predicate) {
      const found = render().find(predicate);
      assert.ok(found, 'Expected image selection control');
      return found;
    }
  };
}

function galleryComponent({ preview = false, response, search = '' } = {}) {
  let params = new URLSearchParams(search);
  const requests = [];
  const gallery = component(path.join('..', 'PerformerImageGallery.jsx'), { performerId: 'p 1' }, {
    'react-router-dom': {
      Link: 'Link', useParams: () => ({ id: 'p 1' }),
      useSearchParams: () => [params, next => { params = new URLSearchParams(next); }]
    },
    '../../../../config': { apiBaseUrl: '' },
    './PerformerImageGallery.css': {}
  }, {
    exportName: preview ? 'PerformerImagePreview' : 'default',
    globals: { FileReader: class {
      readAsDataURL() { this.result = 'data:image/jpeg;base64,Z2FsbGVyeQ=='; this.onload(); }
    }, fetch: async (url, options) => {
      requests.push({ url, options });
      return response(requests.length);
    } }
  });
  return { ...gallery, requests, params: () => params };
}

test('image library pages all images and filters galleries and their images independently', async () => {
  const requests = [];
  const timers = new Map();
  let timerId = 0;
  const library = component('StashImageLibrary.jsx', {}, {
    '../../../../../config': { apiBaseUrl: '' },
    './StashImageLibrary.css': {}
  }, { globals: {
    setTimeout: callback => { const id = ++timerId; timers.set(id, callback); return id; },
    clearTimeout: id => timers.delete(id),
    fetch: async url => {
      requests.push(url);
      const isGallery = url.includes('/galleries?');
      return { ok: true, json: async () => ({ success: true, data: {
        items: isGallery
          ? [{ id: 'g1', title: 'Gallery', cover: null, performerCount: 0, imageCount: 5 }]
          : [{ id: 'i1', title: 'Photo', thumbnail: null, performerCount: 0, galleryCount: 2 }],
        total: 45, page: 1, perPage: 40
      } }) };
    }
  } });
  const flush = async () => {
    library.all();
    const callbacks = [...timers.values()];
    timers.clear();
    await Promise.all(callbacks.map(callback => callback()));
  };
  await flush();
  assert.match(requests[0], /images\?page=1&perPage=40&missingPerformers=false/);
  assert.ok(library.find(node => node.props?.children === '2 galleries'));
  library.find(node => node.type === 'button' && node.props.children === 'Next →').props.onClick();
  await flush();
  assert.match(requests.at(-1), /page=2&perPage=40/);
  library.find(node => node.type === 'select').props.onChange({ target: { value: '20' } });
  await flush();
  assert.match(requests.at(-1), /page=1&perPage=20/);
  library.find(node => node.type === 'input' && node.props.type === 'checkbox').props.onChange({ target: { checked: true } });
  await flush();
  assert.match(requests.at(-1), /missingPerformers=true/);
  library.find(node => node.type === 'button' && node.props.children === 'Galleries').props.onClick();
  await flush();
  assert.match(requests.at(-1), /galleries\?page=1&perPage=20&missingPerformers=false/);
  library.find(node => node.type === 'input' && node.props.type === 'checkbox').props.onChange({ target: { checked: true } });
  await flush();
  assert.match(requests.at(-1), /galleries\?.*missingPerformers=true/);
  assert.ok(library.find(node => node.props?.children === '5 images'));
  library.find(node => node.type === 'button' && node.props.className === 'stash-image-library-card').props.onClick();
  await flush();
  assert.match(requests.at(-1), /images\?.*missingPerformers=true&galleryId=g1/);
  assert.ok(library.find(node => node.props?.children === '2 galleries'));
});

test('image library displays Stash errors and can retry', async () => {
  let scheduled;
  let calls = 0;
  const library = component('StashImageLibrary.jsx', {}, {
    '../../../../../config': { apiBaseUrl: '' }, './StashImageLibrary.css': {}
  }, { globals: {
    setTimeout: callback => { scheduled = callback; return 1; },
    clearTimeout: () => {},
    fetch: async () => {
      calls++;
      return calls === 1
        ? { ok: false, json: async () => ({ error: 'Stash is unavailable' }) }
        : { ok: true, json: async () => ({ success: true, data: { items: [], total: 0 } }) };
    }
  } });
  library.all();
  await scheduled();
  assert.ok(library.find(node => node.props?.role === 'alert'));
  library.find(node => node.type === 'button' && node.props.children === 'Retry').props.onClick();
  library.all();
  await scheduled();
  assert.equal(calls, 2);
  assert.ok(library.find(node => node.type === 'p' && Array.isArray(node.props.children) && node.props.children.join('') === 'No images found.'));
});

test('Stash library exposes the Images tab without the unrelated library filters', () => {
  let selected;
  const library = component('StashLibraryTab.jsx', {
    libraryTab: 'images',
    setLibraryTab: tab => { selected = tab; },
    pagination: {}, currentPage: {}, isLoading: false
  }, {
    'react-router-dom': { Link: 'Link' },
    '../../../../../shared/components/Button': 'Button',
    './StashLibraryOverview': 'Overview',
    './StashImageLibrary': 'ImageLibrary'
  });
  assert.ok(library.find(node => node.type === 'ImageLibrary'));
  assert.equal(library.all().some(node => node.props?.className === 'library-filters'), false);
  library.find(node => node.type === 'button' && node.props['data-library-tab'] === 'images').props.onClick();
  assert.equal(selected, 'images');
});

const galleryResponse = (images = [{ id: 'image 1', title: 'Portrait', paths: { thumbnail: 'https://images.example/one.jpg' } }], total = images.length) =>
  ({ ok: true, json: async () => ({ success: true, data: { performer: { id: 'p 1', name: 'Performer' }, images, total, perPage: 40 } }) });

test('portrait preview fetches six thumbnails and links each photo to the full gallery viewer', async () => {
  const preview = galleryComponent({ preview: true, response: () => galleryResponse() });
  assert.equal(preview.find(node => node.props?.role === 'status').props['aria-label'], 'Loading gallery preview');
  await new Promise(setImmediate);
  assert.equal(preview.requests[0].url, '/api/stash/performers/p%201/images?page=1&perPage=6');
  const thumbnail = preview.find(node => node.type === 'Link' && node.props.className === 'performer-gallery-thumbnail');
  assert.equal(thumbnail.props.to, '/media/stash/performers/p%201/images?image=image%201');
  assert.match(thumbnail.props.children.props.src, /image-proxy\/https%3A%2F%2Fimages.example/);
  assert.equal(preview.find(node => node.type === 'Link' && node.props.className.includes('preview-link')).props.to,
    '/media/stash/performers/p%201/images');
});

test('portrait preview reports failures, retries, and keeps gallery access for an empty collection', async () => {
  const preview = galleryComponent({ preview: true, response: attempt => attempt === 1
    ? { ok: false, json: async () => ({ success: false, error: 'Stash is unavailable' }) }
    : galleryResponse([]) });
  preview.all();
  await new Promise(setImmediate);
  assert.ok(preview.find(node => node.props?.role === 'alert'));
  preview.find(node => node.type === 'button' && node.props.children === 'Retry').props.onClick();
  preview.all();
  await new Promise(setImmediate);
  assert.equal(preview.requests.length, 2);
  assert.ok(preview.find(node => node.props?.className === 'performer-gallery-preview-empty'));
  assert.ok(preview.find(node => node.type === 'Link'));
  assert.equal(preview.all().filter(node => node.props?.className === 'performer-gallery-thumbnail').length, 0);
});

test('gallery opens linked photos, navigates the viewer, closes with Escape, and pages independently', async () => {
  const gallery = galleryComponent({
    search: 'image=image+1',
    response: () => galleryResponse([{ id: 'image 1', title: 'First' }, { id: 'image-2', title: 'Second' }], 45)
  });
  gallery.all();
  await new Promise(setImmediate);
  assert.equal(gallery.requests[0].url, '/api/stash/performers/p%201/images?page=1&perPage=40');
  assert.equal(gallery.find(node => node.type === 'dialog').props['aria-label'], 'First');
  const nextPhoto = gallery.all().filter(node => node.type === 'button' && node.props.children?.includes('Next'))[1];
  nextPhoto.props.onClick();
  assert.equal(gallery.find(node => node.type === 'dialog').props['aria-label'], 'Second');
  let prevented = false;
  gallery.find(node => node.type === 'dialog').props.onCancel({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(gallery.params().has('image'), false);
  assert.equal(gallery.all().some(node => node.type === 'dialog'), false);
  gallery.find(node => node.props?.className === 'performer-gallery-card').props.onClick();
  assert.equal(gallery.params().get('image'), 'image 1');
  gallery.find(node => node.type === 'dialog').props.onCancel({ preventDefault() {} });
  gallery.find(node => node.type === 'button' && node.props.children?.includes('Next')).props.onClick();
  assert.equal(gallery.params().get('page'), '2');
  gallery.all();
  await new Promise(setImmediate);
  assert.equal(gallery.requests[1].url, '/api/stash/performers/p%201/images?page=2&perPage=40');
});

test('gallery saves the full-size image as the portrait, prevents duplicate saves, and confirms success', async () => {
  let finishDownload;
  const gallery = galleryComponent({
    search: 'image=image+1',
    response: count => count === 1 ? galleryResponse() : count === 2
      ? new Promise(resolve => { finishDownload = resolve; })
      : { ok: true, json: async () => ({ success: true, data: { performer: { image: '/portrait' } } }) }
  });
  gallery.all();
  await new Promise(setImmediate);
  const saving = gallery.find(node => node.type === 'button' && node.props.children === 'Set as main image').props.onClick();
  assert.equal(gallery.find(node => node.type === 'button' && node.props.children === 'Saving...').props.disabled, true);
  gallery.find(node => node.type === 'dialog').props.onCancel({ preventDefault() {} });
  assert.equal(gallery.params().get('image'), 'image 1');
  finishDownload({ ok: true, blob: async () => ({ type: 'image/jpeg' }) });
  await saving;
  assert.equal(gallery.requests[1].url, '/api/stash/image-proxy/image/image%201/image');
  assert.equal(gallery.requests[2].url, '/api/stash/performers/p%201');
  assert.equal(gallery.requests[2].options.method, 'PUT');
  assert.deepEqual(JSON.parse(gallery.requests[2].options.body), { image: 'data:image/jpeg;base64,Z2FsbGVyeQ==' });
  assert.equal(gallery.find(node => node.type === 'button' && node.props.children === 'Main image set').props.disabled, true);
  assert.ok(gallery.find(node => node.props?.role === 'status'));
});

test('gallery portrait failures remain visible and can be retried without reimporting the image', async () => {
  const gallery = galleryComponent({
    search: 'image=image+1',
    response: count => count === 1 ? galleryResponse() : count === 3
      ? { ok: false, json: async () => ({ success: false, error: 'Stash unavailable' }) }
      : count % 2 === 0 ? { ok: true, blob: async () => ({ type: 'image/jpeg' }) }
        : { ok: true, json: async () => ({ success: true, data: { performer: { image: '/portrait' } } }) }
  });
  gallery.all();
  await new Promise(setImmediate);
  const saveButton = () => gallery.find(node => node.type === 'button' && node.props.children === 'Set as main image');
  await saveButton().props.onClick();
  assert.equal(gallery.find(node => node.props?.role === 'alert').props.children, 'Stash unavailable');
  assert.equal(saveButton().props.disabled, false);
  assert.equal(gallery.all().some(node => node.props?.role === 'status'), false);
  await saveButton().props.onClick();
  assert.equal(gallery.all().some(node => node.props?.role === 'alert'), false);
  assert.ok(gallery.find(node => node.type === 'button' && node.props.children === 'Main image set'));
  assert.equal(gallery.all().filter(node => node.props?.className === 'performer-gallery-card').length, 1);
  assert.ok(gallery.requests.filter(request => request.options?.method === 'PUT').every(request =>
    !('imageUrls' in JSON.parse(request.options.body))));

  const unconfirmed = galleryComponent({ search: 'image=image+1', response: count => count === 1 ? galleryResponse()
    : count === 2 ? { ok: true, blob: async () => ({ type: 'image/jpeg' }) }
      : { ok: true, json: async () => ({ success: true, data: { performer: { image: null } } }) } });
  unconfirmed.all();
  await new Promise(setImmediate);
  await unconfirmed.find(node => node.type === 'button' && node.props.children === 'Set as main image').props.onClick();
  assert.match(unconfirmed.find(node => node.props?.role === 'alert').props.children, /did not confirm/);
});

test('gallery portrait save rejects failed downloads and non-image responses before updating the performer', async () => {
  for (const response of [
    { ok: false, status: 404 },
    { ok: true, blob: async () => ({ type: 'text/html' }) }
  ]) {
    const gallery = galleryComponent({ search: 'image=image+1', response: count => count === 1 ? galleryResponse() : response });
    gallery.all();
    await new Promise(setImmediate);
    await gallery.find(node => node.type === 'button' && node.props.children === 'Set as main image').props.onClick();
    assert.ok(gallery.find(node => node.props?.role === 'alert'));
    assert.equal(gallery.requests.length, 2);
  }
});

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
  let handler, imported, response, saved;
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
      stashPerformer: {
        findUnique: async () => ({ id: 'p1', name: 'Performer' }),
        update: async ({ data }) => { saved = data; return { id: 'p1', ...data }; }
      },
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
  imported = undefined;
  const galleryPortrait = 'data:image/jpeg;base64,Z2FsbGVyeQ==';
  await handler({ params: { id: 'p1' }, body: { image: galleryPortrait } }, {});
  assert.equal(mutations.length, 2);
  assert.equal(mutations[1].image, galleryPortrait);
  assert.equal(mutations[1].tag_ids, undefined);
  assert.equal(saved.image, '/portrait');
  assert.equal(response.performer.image, '/portrait');
  assert.equal(imported, undefined, 'Selecting a gallery portrait must not reimport images');
});
