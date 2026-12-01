const test = require('node:test');
const assert = require('node:assert/strict');
const { findScenesWithDuplicateFiles } = require('../services/duplicateFileDetection');

test('finds exact duplicate files within a scene using case-insensitive MD5 fingerprints', () => {
  const scene = {
    id: 'scene-1',
    files: [
      { id: 'file-1', fingerprints: [{ type: 'md5', value: 'ABC123' }] },
      { id: 'file-2', fingerprints: [{ type: 'md5', value: 'abc123' }] },
      { id: 'file-3', fingerprints: [{ type: 'md5', value: 'different' }] },
      { id: 'file-4', fingerprints: [{ type: 'oshash', value: 'ABC123' }] }
    ]
  };

  const otherScene = {
    id: 'scene-2',
    files: [{ id: 'file-5', fingerprints: [{ type: 'md5', value: 'abc123' }] }]
  };

  assert.deepStrictEqual(findScenesWithDuplicateFiles([scene, otherScene]), [{
    ...scene,
    duplicateFileGroups: [[scene.files[0], scene.files[1]]]
  }]);
});

test('ignores scenes without multiple matching MD5 fingerprints', () => {
  const scenes = [
    { id: 'unique', files: [{ fingerprints: [{ type: 'md5', value: 'one' }] }] },
    { id: 'missing', files: [{ fingerprints: [{ type: 'oshash', value: 'one' }] }, {}] },
    { id: 'empty', files: [] }
  ];

  assert.deepStrictEqual(findScenesWithDuplicateFiles(scenes), []);
});
