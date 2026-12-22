'use strict';

/**
 * Lightweight static audit & integrity helpers for plugin entries.
 *
 * High-risk flags (direct Tauri internals, child_process, document.cookie,
 * obfuscated blobs, invalid WASM headers, and permission escalations) can
 * quarantine a plugin unless a maintainer sets `allow_flagged: true` in
 * curated.json. Lower-confidence flags remain advisory review warnings.
 */

const crypto = require('crypto');

const MAX_ENTRY_BYTES = 5 * 1024 * 1024; // 5 MB
const WASM_MAGIC = Buffer.from([0x00, 0x61, 0x73, 0x6d]);

const JS_PATTERNS = [
    { id: 'eval', severity: 'warn', label: 'uses eval()', regex: /\beval\s*\(/ },
    { id: 'new-function', severity: 'warn', label: 'uses new Function()', regex: /\bnew\s+Function\s*\(/ },
    { id: 'dynamic-import', severity: 'warn', label: 'uses dynamic import()', regex: /\bimport\s*\(/ },
    { id: 'tauri-global', severity: 'high', label: 'accesses Tauri globals directly', regex: /__TAURI(?:_INTERNALS)?__/ },
    { id: 'child-process', severity: 'high', label: 'references child_process', regex: /\bchild_process\b/ },
    { id: 'document-cookie', severity: 'high', label: 'reads or writes document.cookie', regex: /\bdocument\.cookie\b/ },
    {
        id: 'obfuscated-blob',
        severity: 'high',
        label: 'contains very long encoded string literal',
        regex: /['"`][A-Za-z0-9+/=]{2048,}['"`]/,
    },
];

function sha256Hex(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Inspect the fetched entry file bytes and separate advisory flags from
 * high-risk quarantine reasons.
 *
 * @param {{ type: string, bytes: Buffer }} input
 * @returns {{ flags: string[], quarantineReasons: string[] }}
 */
function assessEntry({ type, bytes }) {
    const flags = [];
    const quarantineReasons = [];

    if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
        const reason = 'entry file is empty';
        return { flags: [reason], quarantineReasons: [reason] };
    }

    if (type === 'wasm') {
        if (bytes.length < 4 || !bytes.subarray(0, 4).equals(WASM_MAGIC)) {
            const reason = 'wasm entry does not start with valid \\0asm magic bytes';
            flags.push(reason);
            quarantineReasons.push(reason);
        }
        return { flags, quarantineReasons };
    }

    if (type === 'js') {
        const source = bytes.toString('utf8');
        for (const rule of JS_PATTERNS) {
            if (rule.regex.test(source)) {
                flags.push(rule.label);
                if (rule.severity === 'high') {
                    quarantineReasons.push(rule.label);
                }
            }
        }
    }

    return { flags, quarantineReasons };
}

/**
 * Convenience wrapper returning all flags (advisory and high-risk).
 *
 * @param {{ type: string, bytes: Buffer }} input
 * @returns {string[]}
 */
function scanEntry(input) {
    return assessEntry(input).flags;
}

/**
 * Compare a built plugin entry against the previous registry entry to surface
 * permission escalations (quarantined) and changes to verified plugins (warn).
 *
 * @param {{ previousEntry?: object, nextEntry: object }} input
 * @returns {{ flags: string[], quarantineReasons: string[] }}
 */
function detectDrift({ previousEntry, nextEntry }) {
    if (!previousEntry) return { flags: [], quarantineReasons: [] };

    const flags = [];
    const quarantineReasons = [];
    const prevPerms = new Set(previousEntry.manifest?.permissions || []);
    const nextPerms = nextEntry.manifest?.permissions || [];
    const addedPerms = nextPerms.filter((perm) => !prevPerms.has(perm));

    if (addedPerms.length > 0) {
        const reason = `new permissions added: ${addedPerms.join(', ')}`;
        flags.push(reason);
        quarantineReasons.push(reason);
    }

    if (nextEntry.verified === true) {
        const prevCommit = previousEntry.commit_sha || null;
        const nextCommit = nextEntry.commit_sha || null;
        const prevHash = previousEntry.sha256 || null;
        const nextHash = nextEntry.sha256 || null;

        if (prevCommit && nextCommit && prevCommit !== nextCommit) {
            flags.push(`verified plugin commit changed: ${prevCommit.slice(0, 7)} -> ${nextCommit.slice(0, 7)}`);
        } else if (prevHash && nextHash && prevHash !== nextHash) {
            flags.push(`verified plugin entry hash changed: ${prevHash.slice(0, 12)} -> ${nextHash.slice(0, 12)}`);
        }
    }

    return { flags, quarantineReasons };
}

/**
 * Render audit findings as Markdown suitable for GITHUB_STEP_SUMMARY.
 *
 * @param {Array<{ repo: string, name: string, version: string, verified: boolean, quarantined?: boolean, flags: string[] }>} records
 * @returns {string}
 */
function formatReport(records) {
    const lines = ['## Plugin Registry Security & Audit Report', ''];

    if (records.length === 0) {
        lines.push('No audit flags raised for this build.');
        return `${lines.join('\n')}\n`;
    }

    lines.push('| Plugin | Version | Verified | Status | Flags |');
    lines.push('| --- | --- | --- | --- | --- |');

    for (const record of records) {
        const verified = record.verified ? 'yes' : 'no';
        const status = record.quarantined ? 'quarantined' : 'warn';
        const flags = record.flags.join('; ');
        lines.push(`| [${record.name}](${record.repo}) | \`${record.version}\` | ${verified} | ${status} | ${flags} |`);
    }

    lines.push('');
    return `${lines.join('\n')}\n`;
}

module.exports = {
    MAX_ENTRY_BYTES,
    WASM_MAGIC,
    sha256Hex,
    assessEntry,
    scanEntry,
    detectDrift,
    formatReport,
};
