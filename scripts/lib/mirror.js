'use strict';

/**
 * Centralized `.ext` release packager for curated/verified plugins that do not
 * publish their own `.ext` GitHub Release asset.
 *
 * Uses a zero-dependency stored-ZIP writer (method 0, valid CRC32) so archives
 * work identically on Linux, macOS, and Windows and extract cleanly in Audion's
 * Rust `zip::ZipArchive` loader.
 */

const https = require('https');
const { sha256Hex } = require('./audit');

const MIRROR_REPO = process.env.AUDION_MIRROR_REPO || process.env.GITHUB_REPOSITORY || 'dupitydumb/audion-plugins';

// Precomputed CRC32 table (IEEE 802.3 polynomial).
const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) {
            c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        table[i] = c >>> 0;
    }
    return table;
})();

function crc32(buffer) {
    let crc = 0xffffffff;
    for (let i = 0; i < buffer.length; i++) {
        crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Build a valid ZIP archive buffer (store method, no compression) from an
 * array of `{ name: string, data: Buffer }` entries.
 *
 * @param {Array<{ name: string, data: Buffer }>} files
 * @returns {Buffer}
 */
function buildZip(files) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const file of files) {
        const nameBuf = Buffer.from(file.name.replace(/\\/g, '/'), 'utf8');
        const dataBuf = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data);
        const checksum = crc32(dataBuf);
        const size = dataBuf.length;

        const localHeader = Buffer.alloc(30);
        localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature
        localHeader.writeUInt16LE(20, 4);         // version needed to extract
        localHeader.writeUInt16LE(0, 6);          // flags
        localHeader.writeUInt16LE(0, 8);          // compression: stored
        localHeader.writeUInt16LE(0, 10);         // mod time
        localHeader.writeUInt16LE(0, 12);         // mod date
        localHeader.writeUInt32LE(checksum, 14);
        localHeader.writeUInt32LE(size, 18);      // compressed size
        localHeader.writeUInt32LE(size, 22);      // uncompressed size
        localHeader.writeUInt16LE(nameBuf.length, 26);
        localHeader.writeUInt16LE(0, 28);         // extra field length

        localParts.push(localHeader, nameBuf, dataBuf);

        const centralHeader = Buffer.alloc(46);
        centralHeader.writeUInt32LE(0x02014b50, 0); // central dir header signature
        centralHeader.writeUInt16LE(20, 4);         // version made by
        centralHeader.writeUInt16LE(20, 6);         // version needed to extract
        centralHeader.writeUInt16LE(0, 8);          // flags
        centralHeader.writeUInt16LE(0, 10);         // compression: stored
        centralHeader.writeUInt16LE(0, 12);         // mod time
        centralHeader.writeUInt16LE(0, 14);         // mod date
        centralHeader.writeUInt32LE(checksum, 16);
        centralHeader.writeUInt32LE(size, 20);
        centralHeader.writeUInt32LE(size, 24);
        centralHeader.writeUInt16LE(nameBuf.length, 28);
        centralHeader.writeUInt16LE(0, 30);         // extra field length
        centralHeader.writeUInt16LE(0, 32);         // comment length
        centralHeader.writeUInt16LE(0, 34);         // disk number
        centralHeader.writeUInt16LE(0, 36);         // internal attrs
        centralHeader.writeUInt32LE(0, 38);         // external attrs
        centralHeader.writeUInt32LE(offset, 42);    // local header offset

        centralParts.push(centralHeader, nameBuf);
        offset += localHeader.length + nameBuf.length + dataBuf.length;
    }

    const centralBuf = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(files.length, 8);
    eocd.writeUInt16LE(files.length, 10);
    eocd.writeUInt32LE(centralBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([...localParts, centralBuf, eocd]);
}

function toSlug(value) {
    return String(value || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'plugin';
}

function shouldMirrorPlugin(entry) {
    return !entry.package && (entry.curated === true || entry.verified === true);
}

function githubApiRequest({ hostname = 'api.github.com', path, method = 'GET', headers = {}, body, token }) {
    return new Promise((resolve, reject) => {
        const auth = token ? { Authorization: `Bearer ${token}` } : {};
        const payload = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(body);
        const contentHeaders = payload ? { 'Content-Length': payload.length } : {};

        const req = https.request(
            {
                hostname,
                path,
                method,
                headers: {
                    'User-Agent': 'Audion-Registry-Builder',
                    Accept: 'application/vnd.github+json',
                    ...auth,
                    ...contentHeaders,
                    ...headers,
                },
            },
            (res) => {
                const chunks = [];
                res.on('data', (chunk) => chunks.push(chunk));
                res.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    let data = null;
                    try {
                        data = text ? JSON.parse(text) : null;
                    } catch {
                        data = null;
                    }
                    resolve({ status: res.statusCode || 0, data, text });
                });
            }
        );

        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

async function ensureRelease(mirrorRepo, tag, name, token) {
    const existing = await githubApiRequest({
        path: `/repos/${mirrorRepo}/releases/tags/${encodeURIComponent(tag)}`,
        token,
    });

    if (existing.status === 200 && existing.data) {
        return existing.data;
    }

    if (existing.status !== 404) {
        throw new Error(`Failed to fetch release ${tag}: HTTP ${existing.status}`);
    }

    const created = await githubApiRequest({
        path: `/repos/${mirrorRepo}/releases`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            tag_name: tag,
            name,
            body: `Automated .ext package releases for ${name}.`,
            draft: false,
            prerelease: false,
        }),
        token,
    });

    if (created.status !== 201 || !created.data) {
        throw new Error(`Failed to create release ${tag}: HTTP ${created.status}`);
    }

    return created.data;
}

/**
 * Package a plugin's manifest and entry file into a `.ext` ZIP and upload it
 * to `ext-<slug>` on the registry repo if not already present.
 */
async function mirrorPluginPackage({
    entry,
    manifest,
    entryBytes,
    previousEntry,
    mirrorRepo = MIRROR_REPO,
    token,
}) {
    if (!token) {
        return { pkg: previousEntry?.package ?? null, warning: 'GITHUB_TOKEN missing, skipping mirror upload' };
    }

    const slug = toSlug(manifest.safe_name || entry.repo.split('/').pop() || manifest.name);
    const version = toSlug(manifest.version).replace(/-/g, '.');
    const tag = `ext-${slug}`;
    const assetName = `${slug}-${manifest.version}.ext`.replace(/[^a-zA-Z0-9._-]/g, '-');

    // Reuse previous mirrored package when the entry hash and version did not change.
    const prevPkg = previousEntry?.package;
    if (
        prevPkg &&
        prevPkg.mirrored === true &&
        prevPkg.name === assetName &&
        previousEntry.sha256 === entry.sha256
    ) {
        return { pkg: prevPkg, warning: null };
    }

    const manifestJson = JSON.stringify({ ...manifest, repo: entry.repo }, null, 2);
    const zipBytes = buildZip([
        { name: 'plugin.json', data: Buffer.from(`${manifestJson}\n`, 'utf8') },
        { name: manifest.entry, data: entryBytes },
    ]);

    const release = await ensureRelease(mirrorRepo, tag, `${manifest.name} (.ext packages)`, token);
    const existingAsset = (release.assets || []).find((a) => a.name === assetName);

    let downloadUrl = existingAsset?.browser_download_url || null;

    if (!existingAsset) {
        const uploadHost = new URL(release.upload_url.replace(/\{[^}]*\}/g, '')).hostname;
        const uploadPath = `${new URL(release.upload_url.replace(/\{[^}]*\}/g, '')).pathname}?name=${encodeURIComponent(assetName)}`;
        const uploaded = await githubApiRequest({
            hostname: uploadHost,
            path: uploadPath,
            method: 'POST',
            headers: { 'Content-Type': 'application/zip' },
            body: zipBytes,
            token,
        });

        if (uploaded.status !== 201 || !uploaded.data?.browser_download_url) {
            throw new Error(`Failed to upload ${assetName}: HTTP ${uploaded.status}`);
        }

        downloadUrl = uploaded.data.browser_download_url;
    }

    return {
        pkg: {
            version: manifest.version || version,
            tag,
            name: assetName,
            url: downloadUrl,
            size: zipBytes.length,
            sha256: sha256Hex(zipBytes),
            format: 'zip',
            mirrored: true,
        },
        warning: null,
    };
}

module.exports = {
    MIRROR_REPO,
    crc32,
    buildZip,
    toSlug,
    shouldMirrorPlugin,
    mirrorPluginPackage,
};
