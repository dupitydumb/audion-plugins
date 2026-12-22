'use strict';

/**
 * Discord webhook notifications for plugin registry changes.
 *
 * Notifications are advisory: failures are logged and never abort a registry
 * build. `allowed_mentions.parse` is pinned to `[]` so plugin names or authors
 * containing `@everyone` / `@here` can never trigger pings.
 */

const https = require('https');
const overlays = require('./overlays');

const MAX_FIELD_LEN = 1024;
const ALLOWED_WEBHOOK_HOSTS = new Set([
    'discord.com',
    'discordapp.com',
    'canary.discord.com',
    'ptb.discord.com',
]);

function isValidDiscordWebhookUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return false;
    try {
        const parsed = new URL(rawUrl.trim());
        return (
            parsed.protocol === 'https:' &&
            ALLOWED_WEBHOOK_HOSTS.has(parsed.hostname.toLowerCase()) &&
            parsed.pathname.startsWith('/api/webhooks/')
        );
    } catch {
        return false;
    }
}

function escapeMarkdown(value) {
    return String(value || '').replace(/([\\*_`~|[\]()])/g, '\\$1');
}

function truncateLines(lines, maxLen = MAX_FIELD_LEN) {
    const out = [];
    let total = 0;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const remaining = lines.length - i;
        const nextLen = total + (out.length > 0 ? 1 : 0) + line.length;

        if (nextLen > maxLen - 32) {
            out.push(`…and ${remaining} more`);
            break;
        }

        out.push(line);
        total = nextLen;
    }

    return out.join('\n');
}

/**
 * Diff previous and next registry catalogs for added, updated, and removed plugins.
 */
function diffRegistry(previous, next) {
    const prevList = Array.isArray(previous?.plugins) ? previous.plugins : [];
    const nextList = Array.isArray(next?.plugins) ? next.plugins : [];

    const prevByRepo = new Map(prevList.map((p) => [overlays.normaliseRepo(p.repo), p]));
    const nextByRepo = new Map(nextList.map((p) => [overlays.normaliseRepo(p.repo), p]));

    const added = [];
    const updated = [];
    const removed = [];

    for (const [key, plugin] of nextByRepo.entries()) {
        const prev = prevByRepo.get(key);
        if (!prev) {
            added.push({
                name: plugin.manifest?.name || plugin.repo,
                version: plugin.manifest?.version || '?',
                author: plugin.manifest?.author || 'Unknown',
                repo: plugin.repo,
            });
            continue;
        }

        const fromVersion = prev.manifest?.version || '?';
        const toVersion = plugin.manifest?.version || '?';
        if (fromVersion !== toVersion) {
            updated.push({
                name: plugin.manifest?.name || plugin.repo,
                fromVersion,
                toVersion,
                author: plugin.manifest?.author || 'Unknown',
                repo: plugin.repo,
            });
        }
    }

    for (const [key, plugin] of prevByRepo.entries()) {
        if (!nextByRepo.has(key)) {
            removed.push({
                name: plugin.manifest?.name || plugin.repo,
                version: plugin.manifest?.version || '?',
                repo: plugin.repo,
            });
        }
    }

    return {
        added,
        updated,
        removed,
        hasChanges: added.length > 0 || updated.length > 0 || removed.length > 0,
    };
}

/**
 * Build a Discord webhook JSON payload for the given registry diff.
 * Returns `null` when there are no notable changes.
 */
function buildDiscordPayload(diff) {
    if (!diff || !diff.hasChanges) return null;

    const embeds = [];
    const timestamp = new Date().toISOString();

    if (diff.added.length > 0) {
        const lines = diff.added.map(
            (p) => `• [${escapeMarkdown(p.name)}](${p.repo}) \`v${p.version}\` by ${escapeMarkdown(p.author)}`
        );
        embeds.push({
            title: diff.added.length === 1 ? 'New Plugin Added' : `${diff.added.length} New Plugins Added`,
            color: 0x22c55e,
            description: truncateLines(lines, 4000),
            timestamp,
        });
    }

    if (diff.updated.length > 0) {
        const lines = diff.updated.map(
            (p) => `• [${escapeMarkdown(p.name)}](${p.repo}) \`v${p.fromVersion}\` → \`v${p.toVersion}\``
        );
        embeds.push({
            title: diff.updated.length === 1 ? 'Plugin Updated' : `${diff.updated.length} Plugins Updated`,
            color: 0x3b82f6,
            description: truncateLines(lines, 4000),
            timestamp,
        });
    }

    if (diff.removed.length > 0) {
        const lines = diff.removed.map(
            (p) => `• [${escapeMarkdown(p.name)}](${p.repo}) \`v${p.version}\``
        );
        embeds.push({
            title: diff.removed.length === 1 ? 'Plugin Removed' : `${diff.removed.length} Plugins Removed`,
            color: 0xf97316,
            description: truncateLines(lines, 4000),
            timestamp,
        });
    }

    return {
        username: 'Audion Plugin Registry',
        allowed_mentions: { parse: [] },
        embeds,
    };
}

function sendDiscordWebhook(webhookUrl, payload) {
    return new Promise((resolve, reject) => {
        if (!isValidDiscordWebhookUrl(webhookUrl)) {
            reject(new Error('Invalid Discord webhook URL'));
            return;
        }

        const parsed = new URL(webhookUrl.trim());
        const body = Buffer.from(JSON.stringify(payload), 'utf8');

        const req = https.request(
            {
                hostname: parsed.hostname,
                path: `${parsed.pathname}${parsed.search}`,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': body.length,
                    'User-Agent': 'Audion-Registry-Builder',
                },
            },
            (res) => {
                res.resume();
                if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
                    resolve(res.statusCode);
                } else {
                    reject(new Error(`Discord webhook returned HTTP ${res.statusCode}`));
                }
            }
        );

        req.on('error', reject);
        req.setTimeout(15_000, () => {
            req.destroy(new Error('Discord webhook request timed out'));
        });
        req.write(body);
        req.end();
    });
}

module.exports = {
    isValidDiscordWebhookUrl,
    diffRegistry,
    buildDiscordPayload,
    sendDiscordWebhook,
};
