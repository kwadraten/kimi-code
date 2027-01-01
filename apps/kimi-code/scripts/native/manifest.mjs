export const NATIVE_ASSET_MANIFEST_VERSION = 2;

export function buildManifestKey(target) {
  return `native/${target}/manifest.json`;
}

export function buildAssetKey(target, packageRoot, relativePath) {
  return `native/${target}/${packageRoot}/${relativePath}`;
}
