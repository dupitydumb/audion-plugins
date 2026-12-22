'use strict';

/**
 * Detection and hashing for versioned `.ext` GitHub Release assets.
 */

const { sha256Hex } = require('./audit');

const MAX_PACKAGE_BYTES = 20 * 1024 * 1024; // 20 MB
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

/**
 * Find the first `.ext` asset attached to a GitHub release.
 *
 * @param {object|null} release
 * @returns {object|null}
 */
function findExtAsset(release) {
    if (!release || !Array.isArray(release.assets)) return null;
    return (
        release.assets.find(
            (asset) =>
                typeof asset?.name === 'string' &&
                asset.name.toLowerCase().endsWith('.ext') &&
                typeof asset.browser_download_url === 'string'
        ) || null
    );
}

/**
 * Build the registry `package` metadata object for a `.ext` release asset.
 */
function buildPackageInfo({ release, asset, bytes, fallbackVersion }) {
    const tag = typeof release?.tag_name === 'string' ? release.tag_name : null;
    const version = tag ? tag.replace(/^v/i, '') : fallbackVersion;
    const isZip = bytes.length >= 4 && bytes.subarray(0, 4).equals(ZIP_MAGIC);

    return {
        version,
        tag,
        name: asset.name,
        url: asset.browser_download_url,
        size: bytes.length,
        sha256: sha256Hex(bytes),
        format: isZip ? 'zip' : 'raw',
    };
}

/**
 * Fetch and hash the `.ext` asset from a GitHub release, if present and within
 * the size limit.
 *
 * @param {object|null} release
 * @param {{ fetchUrlBytes: Function, fallbackVersion?: string, maxBytes?: number }} options
 * @returns {Promise<{ pkg: object|null, warning: string|null }>}
 */
async function resolveReleasePackage(
    release,
    { fetchUrlBytes, fallbackVersion = null, maxBytes = MAX_PACKAGE_BYTES }
) {
    const asset = findExtAsset(release);
    if (!asset) return { pkg: null, warning: null };

    if (typeof asset.size === 'number' && asset.size > maxBytes) {
        return {
            pkg: null,
            warning: `release asset "${asset.name}" exceeds ${maxBytes} bytes (${asset.size})`,
        };
    }

    const bytes = await fetchUrlBytes(asset.browser_download_url);
    if (!bytes) {
        return {
            pkg: null,
            warning: `release asset "${asset.name}" could not be downloaded`,
        };
    }

    if (bytes.length > maxBytes) {
        return {
            pkg: null,
            warning: `release asset "${asset.name}" exceeds ${maxBytes} bytes (${bytes.length})`,
        };
    }

    return {
        pkg: buildPackageInfo({ release, asset, bytes, fallbackVersion }),
        warning: null,
    };
}

module.exports = {
    MAX_PACKAGE_BYTES,
    ZIP_MAGIC,
    findExtAsset,
    buildPackageInfo,
    resolveReleasePackage,
};
