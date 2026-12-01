function findScenesWithDuplicateFiles(scenes) {
  return scenes.flatMap(scene => {
    const filesByMd5 = new Map();

    for (const file of scene.files || []) {
      const md5 = file.fingerprints
        ?.find(fingerprint => fingerprint.type === 'md5')
        ?.value
        ?.trim()
        .toLowerCase();

      if (!md5) continue;

      if (!filesByMd5.has(md5)) {
        filesByMd5.set(md5, []);
      }
      filesByMd5.get(md5).push(file);
    }

    const duplicateFileGroups = Array.from(filesByMd5.values())
      .filter(files => files.length > 1);

    return duplicateFileGroups.length > 0
      ? [{ ...scene, duplicateFileGroups }]
      : [];
  });
}

module.exports = { findScenesWithDuplicateFiles };
