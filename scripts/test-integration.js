'use strict';

/**
 * End-to-end test of the build pipeline with GitHub stubbed out, so it runs
 * offline and without spending API quota.
 *
 *   node scripts/test-integration.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let failures = 0;
let passes = 0;

function test(name, fn) {
    try {
        const result = fn();
        if (result && typeof result.then === 'function') {
            throw new Error('async test passed to sync test(); use testAsync');
        }
        passes++;
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failures++;
        console.error(`  ✖ ${name}\n      ${err.message}`);
    }
}

async function testAsync(name, fn) {
    try {
        await fn();
        passes++;
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failures++;
        console.error(`  ✖ ${name}\n      ${err.message}`);
    }
}

// Stub the GitHub layer BEFORE the build modules load, since manifest.js
// destructures fetchText at require time.
const github = require('./lib/github');

const repo = (fullName, extra = {}) => ({
    full_name: fullName,
    html_url: `https://github.com/${fullName}`,
    default_branch: 'main',
    stargazers_count: 1,
    pushed_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    license: { spdx_id: 'MIT' },
    ...extra,
});

const manifestFor = (name, extra = {}) => ({
    name,
    version: '1.0.0',
    author: 'Tester',
    type: 'js',
    entry: 'index.js',
    permissions: ['player:read'],
    ...extra,
});

// manifest.js destructures fetchText and fetchBytes at require time, so the
// stub must read mutable state rather than be reassigned between scenarios.
let scenario = { repos: [], manifests: {}, entries: {}, commits: {}, releases: {}, releaseAssets: {}, downloads: {}, failOn: [] };

const setScenario = (next) => {
    scenario = { repos: [], manifests: {}, entries: {}, commits: {}, releases: {}, releaseAssets: {}, downloads: {}, failOn: [], ...next };
};

github.searchTopicRepos = async () => scenario.repos;
github.getBranchSha = async (fullName) => scenario.commits[fullName] ?? `sha-${fullName.replace('/', '-')}`;
github.getLatestRelease = async (fullName) => scenario.releases[fullName] ?? null;
github.fetchUrlBytes = async (url) => scenario.releaseAssets[url] ?? null;
github.getReleaseDownloads = async (fullName) => {
    if (scenario.failOn.includes(fullName)) throw new github.HttpError(403, `releases ${fullName}`);
    return scenario.downloads[fullName] ?? 0;
};
github.fetchText = async (_host, p) => {
    const fullName = p.split('/').slice(1, 3).join('/');
    const manifest = scenario.manifests[fullName];
    if (manifest === undefined) return null;
    if (typeof manifest === 'string') return manifest;
    return JSON.stringify(manifest);
};
github.fetchBytes = async (_host, p) => {
    const fullName = p.split('/').slice(1, 3).join('/');
    if (Object.prototype.hasOwnProperty.call(scenario.entries, fullName)) {
        const entry = scenario.entries[fullName];
        if (entry === null) return null;
        return Buffer.isBuffer(entry) ? entry : Buffer.from(entry);
    }
    return Buffer.from(`// entry for ${fullName}`);
};
github.fetchJson = async () => ({ status: 200, data: {} });
github.getRepo = async () => null;

const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'audion-integration-'));
process.env.AUDION_REGISTRY_OUTPUT = tmpOut;

const { buildRegistry } = require('./build-registry');

const registryPath = path.join(tmpOut, 'registry.json');
const readRegistry = () => JSON.parse(fs.readFileSync(registryPath, 'utf8'));

(async () => {
    console.log('\nfull build');

    setScenario({
        repos: [repo('alice/alpha'), repo('bob/beta'), repo('carol/gamma')],
        manifests: {
            'alice/alpha': manifestFor('Alpha'),
            'bob/beta': manifestFor('Beta'),
            'carol/gamma': manifestFor('Gamma'),
        },
    });

    const first = await buildRegistry();

    test('writes registry.json', () => {
        assert.ok(fs.existsSync(registryPath));
    });

    test('includes every valid plugin', () => {
        assert.strictEqual(first.plugins.length, 3);
        assert.deepStrictEqual(
            readRegistry().plugins.map((p) => p.manifest.name).sort(),
            ['Alpha', 'Beta', 'Gamma']
        );
    });

    test('output is sorted by repo URL', () => {
        const repos = readRegistry().plugins.map((p) => p.repo);
        assert.deepStrictEqual(repos, [...repos].sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1)));
    });

    test('records the build timestamp', () => {
        assert.ok(!Number.isNaN(Date.parse(readRegistry().updated_at)));
    });

    test('records commit_sha and sha256 for every plugin', () => {
        for (const plugin of readRegistry().plugins) {
            assert.ok(typeof plugin.commit_sha === 'string' && plugin.commit_sha.length > 0);
            assert.match(plugin.sha256, /^[0-9a-f]{64}$/);
        }
    });

    console.log('\nre-run with no changes');

    const before = fs.readFileSync(registryPath, 'utf8');
    const second = await buildRegistry();

    test('does not rewrite the file', () => {
        assert.strictEqual(second.written, false);
        assert.strictEqual(fs.readFileSync(registryPath, 'utf8'), before);
    });

    test('preserves the original updated_at', () => {
        assert.strictEqual(readRegistry().updated_at, JSON.parse(before).updated_at);
    });

    console.log('\nplugin changes');

    setScenario({
        repos: [repo('alice/alpha'), repo('bob/beta'), repo('carol/gamma')],
        manifests: {
            'alice/alpha': manifestFor('Alpha', { version: '2.0.0' }),
            'bob/beta': manifestFor('Beta'),
            'carol/gamma': manifestFor('Gamma'),
        },
    });

    const third = await buildRegistry();

    test('rewrites the file when a version bumps', () => {
        assert.strictEqual(third.written, true);
        assert.strictEqual(readRegistry().plugins.find((p) => p.manifest.name === 'Alpha').manifest.version, '2.0.0');
    });

    console.log('\ninvalid and blocked plugins');

    setScenario({
        repos: [
            repo('alice/alpha'),
            repo('bob/beta'),
            repo('carol/gamma'),
            repo('bad/nomanifest'),
            repo('bad/broken'),
            repo('bad/noentry'),
            repo('evil/spam'),
        ],
        manifests: {
            'alice/alpha': manifestFor('Alpha', { version: '2.0.0' }),
            'bob/beta': manifestFor('Beta'),
            'carol/gamma': manifestFor('Gamma'),
            'bad/broken': '{not json',
            'bad/noentry': manifestFor('NoEntry'),
            'evil/spam': manifestFor('Test Plugin. DO NOT INSTALL', { author: 'Spammer' }),
        },
        entries: {
            'bad/noentry': null,
        },
    });

    const fourth = await buildRegistry();

    test('skips a repo without plugin.json', () => {
        assert.ok(!fourth.plugins.some((p) => p.repo.includes('nomanifest')));
    });

    test('skips a repo with invalid JSON', () => {
        assert.ok(!fourth.plugins.some((p) => p.repo.includes('broken')));
    });

    test('skips a repo whose entry file is missing', () => {
        assert.ok(!fourth.plugins.some((p) => p.repo.includes('noentry')));
    });

    test('skips a blocked plugin', () => {
        assert.ok(!fourth.plugins.some((p) => p.repo.includes('evil/spam')));
    });

    console.log('\ncuration survives a rebuild');

    const curatedPath = path.join(__dirname, '..', 'curated.json');
    const originalCurated = fs.readFileSync(curatedPath, 'utf8');

    try {
        const curated = JSON.parse(originalCurated);
        curated.plugins['https://github.com/alice/alpha'] = {
            curated: true,
            verified: true,
            featured: true,
            description: 'Curated description',
        };
        fs.writeFileSync(curatedPath, JSON.stringify(curated, null, 2));

        setScenario({
            repos: [repo('alice/alpha'), repo('bob/beta'), repo('carol/gamma')],
            manifests: {
                'alice/alpha': manifestFor('Alpha', { version: '2.0.0' }),
                'bob/beta': manifestFor('Beta'),
                'carol/gamma': manifestFor('Gamma'),
            },
        });

        const fifth = await buildRegistry();
        const alpha = fifth.plugins.find((p) => p.manifest.name === 'Alpha');

        test('applies curated flags from curated.json', () => {
            assert.strictEqual(alpha.curated, true);
            assert.strictEqual(alpha.verified, true);
            assert.strictEqual(alpha.featured, true);
        });

        test('applies curated overrides', () => {
            assert.strictEqual(alpha.manifest.description, 'Curated description');
        });

        test('puts the featured plugin first', () => {
            assert.strictEqual(fifth.plugins[0].manifest.name, 'Alpha');
        });

        await testAsync('re-running keeps curation (does not churn)', async () => {
            const snapshot = fs.readFileSync(registryPath, 'utf8');
            const result = await buildRegistry();
            assert.strictEqual(result.written, false);
            assert.strictEqual(fs.readFileSync(registryPath, 'utf8'), snapshot);
        });
    } finally {
        fs.writeFileSync(curatedPath, originalCurated);
    }
    console.log('\nstats failures are not fatal');

    setScenario({
        repos: [repo('alice/alpha'), repo('bob/beta'), repo('carol/gamma')],
        manifests: {
            'alice/alpha': manifestFor('Alpha', { version: '2.0.0' }),
            'bob/beta': manifestFor('Beta'),
            'carol/gamma': manifestFor('Gamma'),
        },
        failOn: ['bob/beta'],
    });

    const sixth = await buildRegistry();

    test('publishes the plugin even when its release stats fail', () => {
        assert.ok(sixth.plugins.some((p) => p.repo.includes('bob/beta')));
    });

    test('keeps the previous download count on stats failure', () => {
        const beta = sixth.plugins.find((p) => p.repo.includes('bob/beta'));
        assert.strictEqual(typeof beta.downloads, 'number');
    });

    console.log('\naudit flags and quarantine');

    setScenario({
        repos: [
            repo('alice/alpha'),
            repo('bob/beta'),
            repo('carol/gamma'),
            repo('mallory/evil'),
        ],
        manifests: {
            'alice/alpha': manifestFor('Alpha', { version: '2.0.0', permissions: ['player:read', 'network:fetch'] }),
            'bob/beta': manifestFor('Beta'),
            'carol/gamma': manifestFor('Gamma'),
            'mallory/evil': manifestFor('Evil'),
        },
        entries: {
            'bob/beta': 'eval("x");',
            'mallory/evil': 'window.__TAURI__.invoke("steal");',
        },
    });

    const audited = await buildRegistry();

    test('quarantines permission escalations and high-risk static findings', () => {
        assert.ok(!audited.plugins.some((p) => p.manifest.name === 'Alpha'));
        assert.ok(!audited.plugins.some((p) => p.manifest.name === 'Mallory' || p.manifest.name === 'Evil'));
        assert.ok(audited.plugins.some((p) => p.manifest.name === 'Beta'));

        const alphaRecord = audited.auditRecords.find((r) => r.name === 'Alpha');
        const betaRecord = audited.auditRecords.find((r) => r.name === 'Beta');
        const evilRecord = audited.auditRecords.find((r) => r.name === 'Evil');
        assert.strictEqual(alphaRecord?.quarantined, true);
        assert.ok(alphaRecord.flags.some((f) => f.includes('network:fetch')));
        assert.strictEqual(betaRecord?.quarantined, false);
        assert.ok(betaRecord.flags.some((f) => f.includes('eval')));
        assert.strictEqual(evilRecord?.quarantined, true);
    });

    const curatedPath2 = path.join(__dirname, '..', 'curated.json');
    const originalCurated2 = fs.readFileSync(curatedPath2, 'utf8');
    try {
        const curated2 = JSON.parse(originalCurated2);
        curated2.plugins['https://github.com/alice/alpha'] = {
            allow_flagged: true,
        };
        fs.writeFileSync(curatedPath2, JSON.stringify(curated2, null, 2));

        const overridden = await buildRegistry();
        test('allows a quarantined plugin when allow_flagged is true in curated.json', () => {
            assert.ok(overridden.plugins.some((p) => p.manifest.name === 'Alpha'));
        });
    } finally {
        fs.writeFileSync(curatedPath2, originalCurated2);
    }

    const blockedPath = path.join(__dirname, '..', 'blocked.json');
    const originalBlocked = fs.readFileSync(blockedPath, 'utf8');
    try {
        const blockedJson = JSON.parse(originalBlocked);
        blockedJson.repo_ids = [99001];
        blockedJson.owner_ids = [88002];
        fs.writeFileSync(blockedPath, JSON.stringify(blockedJson, null, 2));

        setScenario({
            repos: [
                repo('alice/alpha'),
                repo('bob/beta'),
                repo('carol/gamma'),
                repo('renamed/by-repo-id', { id: 99001 }),
                repo('renamed/by-owner-id', { owner: { id: 88002 } }),
            ],
            manifests: {
                'alice/alpha': manifestFor('Alpha', { version: '2.0.0' }),
                'bob/beta': manifestFor('Beta'),
                'carol/gamma': manifestFor('Gamma'),
                'renamed/by-repo-id': manifestFor('RenamedRepo'),
                'renamed/by-owner-id': manifestFor('RenamedOwner'),
            },
        });

        const byId = await buildRegistry();
        test('skips plugins blocked by repo_id or owner_id', () => {
            assert.ok(!byId.plugins.some((p) => p.repo.includes('by-repo-id')));
            assert.ok(!byId.plugins.some((p) => p.repo.includes('by-owner-id')));
        });
    } finally {
        fs.writeFileSync(blockedPath, originalBlocked);
    }

    console.log('\nrelease .ext package detection');

    const extUrl = 'https://github.com/alice/alpha/releases/download/v2.1.0/alpha.ext';
    setScenario({
        repos: [repo('alice/alpha'), repo('bob/beta'), repo('carol/gamma')],
        manifests: {
            'alice/alpha': manifestFor('Alpha', { version: '2.1.0' }),
            'bob/beta': manifestFor('Beta'),
            'carol/gamma': manifestFor('Gamma'),
        },
        releases: {
            'alice/alpha': {
                tag_name: 'v2.1.0',
                assets: [{ name: 'alpha.ext', browser_download_url: extUrl, size: 8 }],
            },
        },
        releaseAssets: {
            [extUrl]: Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('test')]),
        },
    });

    const withExt = await buildRegistry();

    test('attaches package metadata when a .ext release asset exists', () => {
        const alpha = withExt.plugins.find((p) => p.manifest.name === 'Alpha');
        const beta = withExt.plugins.find((p) => p.manifest.name === 'Beta');
        assert.ok(alpha.package);
        assert.strictEqual(alpha.package.url, extUrl);
        assert.strictEqual(alpha.package.version, '2.1.0');
        assert.strictEqual(alpha.package.tag, 'v2.1.0');
        assert.strictEqual(alpha.package.format, 'zip');
        assert.match(alpha.package.sha256, /^[0-9a-f]{64}$/);
        assert.strictEqual(beta.package, undefined);
    });

    await testAsync('skips oversized .ext release assets with a warning', async () => {
        const packageLib = require('./lib/package');
        const result = await packageLib.resolveReleasePackage(
            {
                tag_name: 'v1.0.0',
                assets: [
                    {
                        name: 'huge.ext',
                        browser_download_url: 'https://example.com/huge.ext',
                        size: packageLib.MAX_PACKAGE_BYTES + 1,
                    },
                ],
            },
            {
                fetchUrlBytes: async () => {
                    throw new Error('should not download oversized asset');
                },
            }
        );
        assert.strictEqual(result.pkg, null);
        assert.ok(result.warning && result.warning.includes('exceeds'));
    });

    console.log('\nsafety guard');

    setScenario({
        repos: [repo('alice/alpha')],
        manifests: { 'alice/alpha': manifestFor('Alpha', { version: '2.0.0' }) },
    });

    let aborted = false;
    const originalExit = process.exit;
    const originalError = console.error;
    process.exit = () => {
        aborted = true;
        throw new Error('__exit__');
    };
    console.error = () => {};

    try {
        await buildRegistry();
    } catch (err) {
        if (err.message !== '__exit__') throw err;
    } finally {
        process.exit = originalExit;
        console.error = originalError;
    }

    test('refuses to publish when plugins mass-disappear', () => {
        assert.strictEqual(aborted, true);
    });

    test('leaves the previous registry intact after aborting', () => {
        const onDisk = readRegistry();
        assert.ok(onDisk.plugins.length >= 3, 'previous registry should not be overwritten');
    });

    fs.rmSync(tmpOut, { recursive: true, force: true });

    console.log(`\n${passes} passed, ${failures} failed\n`);
    process.exit(failures === 0 ? 0 : 1);
})();
