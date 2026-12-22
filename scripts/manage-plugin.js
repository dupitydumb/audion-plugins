#!/usr/bin/env node
'use strict';

/**
 * Helper to update curated.json or blocked.json without editing JSON by hand.
 *
 * Used by .github/workflows/manage-plugin.yml (via env vars to avoid shell
 * injection) and usable locally:
 *   node scripts/manage-plugin.js --action allow_flagged --repo https://github.com/owner/repo --note "Reviewed"
 */

const fs = require('fs');
const overlays = require('./lib/overlays');

const VALID_ACTIONS = new Set([
    'allow_flagged',
    'revoke_allow',
    'verify',
    'curate',
    'feature',
    'hide',
    'unhide',
    'block',
]);

function parseArgs(argv) {
    const out = {};
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--action' && argv[i + 1]) out.action = argv[++i];
        else if (arg === '--repo' && argv[i + 1]) out.repo = argv[++i];
        else if (arg === '--note' && argv[i + 1]) out.note = argv[++i];
    }
    return out;
}

function parseGitHubRepoUrl(input) {
    if (typeof input !== 'string' || input.trim() === '') {
        throw new Error('repo_url is required');
    }

    const cleaned = overlays.normaliseRepo(input.trim().replace(/\/+$/, ''));
    const match = cleaned.match(/^github\.com\/([a-z0-9_.-]+)\/([a-z0-9_.-]+)$/);
    if (!match) {
        throw new Error(`Invalid GitHub repository URL: "${input}" (expected https://github.com/owner/repo)`);
    }

    const [, owner, repo] = match;
    return {
        normalised: `github.com/${owner}/${repo}`,
        url: `https://github.com/${owner}/${repo}`,
    };
}

function findMatchingKey(pluginsObj, targetNormalised) {
    return Object.keys(pluginsObj).find(
        (key) => !key.startsWith('_') && overlays.normaliseRepo(key) === targetNormalised
    );
}

/**
 * Pure helper applying a management action to curated/blocked JSON objects.
 */
function applyAction({ curated, blocked, action, repoInput, note }) {
    if (!VALID_ACTIONS.has(action)) {
        throw new Error(`Unknown action "${action}" (expected one of: ${[...VALID_ACTIONS].join(', ')})`);
    }

    const repo = parseGitHubRepoUrl(repoInput);
    const nextCurated = {
        ...curated,
        plugins: { ...(curated.plugins || {}) },
    };
    const nextBlocked = {
        ...blocked,
        repos: Array.isArray(blocked.repos) ? [...blocked.repos] : [],
        repo_ids: Array.isArray(blocked.repo_ids) ? [...blocked.repo_ids] : [],
        owner_ids: Array.isArray(blocked.owner_ids) ? [...blocked.owner_ids] : [],
        authors: Array.isArray(blocked.authors) ? [...blocked.authors] : [],
        names: Array.isArray(blocked.names) ? [...blocked.names] : [],
    };

    if (action === 'block') {
        const alreadyBlocked = nextBlocked.repos.some((r) => overlays.normaliseRepo(r) === repo.normalised);
        if (!alreadyBlocked) {
            nextBlocked.repos.push(repo.normalised);
        }
        return { target: 'blocked', repo, curated: nextCurated, blocked: nextBlocked };
    }

    const existingKey = findMatchingKey(nextCurated.plugins, repo.normalised);
    const key = existingKey || repo.url;
    const entry = { ...(nextCurated.plugins[key] || {}) };

    switch (action) {
        case 'allow_flagged':
            entry.allow_flagged = true;
            break;
        case 'revoke_allow':
            delete entry.allow_flagged;
            break;
        case 'verify':
            entry.curated = true;
            entry.verified = true;
            break;
        case 'curate':
            entry.curated = true;
            break;
        case 'feature':
            entry.curated = true;
            entry.featured = true;
            break;
        case 'hide':
            entry.hidden = true;
            break;
        case 'unhide':
            delete entry.hidden;
            break;
    }

    if (typeof note === 'string' && note.trim() !== '') {
        entry.note = note.trim();
    }

    nextCurated.plugins[key] = entry;
    return { target: 'curated', repo, curated: nextCurated, blocked: nextBlocked };
}

function writeJson(filePath, data) {
    fs.writeFileSync(filePath, `${JSON.stringify(data, null, 4)}\n`, 'utf8');
}

function main() {
    const cli = parseArgs(process.argv.slice(2));
    const action = (process.env.MANAGE_ACTION || cli.action || '').trim();
    const repoInput = (process.env.MANAGE_REPO || cli.repo || '').trim();
    const note = process.env.MANAGE_NOTE ?? cli.note ?? '';

    const curated = overlays.readJson(overlays.CURATED_PATH, { plugins: {} });
    const blocked = overlays.readJson(overlays.BLOCKED_PATH, {
        repos: [],
        repo_ids: [],
        owner_ids: [],
        authors: [],
        names: [],
    });

    const result = applyAction({ curated, blocked, action, repoInput, note });

    if (result.target === 'blocked') {
        writeJson(overlays.BLOCKED_PATH, result.blocked);
        console.log(`✓ Added ${result.repo.normalised} to blocked.json`);
    } else {
        writeJson(overlays.CURATED_PATH, result.curated);
        console.log(`✓ Applied "${action}" to ${result.repo.url} in curated.json`);
    }
}

module.exports = {
    VALID_ACTIONS,
    parseGitHubRepoUrl,
    applyAction,
};

if (require.main === module) {
    try {
        main();
    } catch (err) {
        console.error(`\n✖ ${err.message}`);
        process.exit(1);
    }
}
