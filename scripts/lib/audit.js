'use strict';

/**
 * Lightweight static audit & integrity helpers for plugin entries.
 *
 * Findings are advisory review flags, not automatic hard blocks, so legitimate
 * plugins are not silently dropped from the registry.
 */

const crypto = require('crypto');

const MAX_ENTRY_BYTES = 5 * 1024 * 1024; // 5 MB
const WASM_MAGIC = Buffer.from([0x00, 0x61, 0x73, 0x6d]);

// Patterns worth surfacing to maintainers during review.
const JS_PATTERNS = [
    { id: 'eval', label: 'uses eval()', regex: /\beval\s*\(/ },
    { id: 'new-function', label: 'uses new Function()', regex: /\bnew\s+Function\s*\(/ },
    { id: 'dynamic-import', label: 'uses dynamic import()', regex: /\bimport\s*\(/ },
    { id: 'tauri-global', label: 'accesses Tauri globals directly', regex: /__TAURI(?:_INTERNALS)?__/ },
    { id: 'child-process', label: 'references child_process', regex: /\bchild_process\b/ },
    { id: 'document-cookie', label: 'reads or writes document.cookie', regex: /\bdocument\.cookie\b/ },
    { id: 'obfuscated-blob', label: 'contains very long encoded string literal', regex: /['"`][A-Za-z0-9+/=]{2048,}['"`]/ },
];

function sha256Hex(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Inspect the fetched entry file bytes and return advisory findings.
 *
 * @param {{ type: string, bytes: Buffer }} input
 * @returns {string[]}
 */
function scanEntry({ type, bytes }) {
    const findings = [];

    if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
        findings.push('entry file is empty');
        return findings;
    }

    if (type === 'wasm') {
        if (bytes.length < 4 || !bytes.subarray(0, 4).equals(WASM_MAGIC)) {
            findings.push('wasm entry does not start with valid \\0asm magic bytes');
        }
        return findings;
    }

    if (type === 'js') {
        const source = bytes.toString('utf8');
        for (const rule of JS_PATTERNS) {
            if (rule.regex.test(source)) {
                findings.push(rule.label);
            }
        }
    }

    return findings;
}

/**
 * Compare a built plugin entry against the previous registry entry to surface
 * permission escalations and changes to manually verified plugins.
 *
 * @param {{ previousEntry?: object, nextEntry: object }} input
 * @returns {string[]}
 */
function detectDrift({ previousEntry, nextEntry }) {
    if (!previousEntry) return [];

    const findings = [];
    const prevPerms = new Set(previousEntry.manifest?.permissions || []);
    const nextPerms = nextEntry.manifest?.permissions || [];
    const addedPerms = nextPerms.filter((perm) => !prevPerms.has(perm));

    if (addedPerms.length > 0) {
        findings.push(`new permissions added: ${addedPerms.join(', ')}`);
    }

    if (nextEntry.verified === true) {
        const prevCommit = previousEntry.commit_sha || null;
        const nextCommit = nextEntry.commit_sha || null;
        const prevHash = previousEntry.sha256 || null;
        const nextHash = nextEntry.sha256 || null;

        if (prevCommit && nextCommit && prevCommit !== nextCommit) {
            findings.push(`verified plugin commit changed: ${prevCommit.slice(0, 7)} -> ${nextCommit.slice(0, 7)}`);
        } else if (prevHash && nextHash && prevHash !== nextHash) {
            findings.push(`verified plugin entry hash changed: ${prevHash.slice(0, 12)} -> ${nextHash.slice(0, 12)}`);
        }
    }

    return findings;
}

/**
 * Render audit findings as Markdown suitable for GITHUB_STEP_SUMMARY.
 *
 * @param {Array<{ repo: string, name: string, version: string, verified: boolean, flags: string[] }>} records
 * @returns {string}
 */
function formatReport(records) {
    const lines = ['## Plugin Registry Security & Audit Report', ''];

    if (records.length === 0) {
        lines.push('No audit flags raised for this build.');
        return `${lines.join('\n')}\n`;
    }

    lines.push('| Plugin | Version | Verified | Flags |');
    lines.push('| --- | --- | --- | --- |');

    for (const record of records) {
        const verified = record.verified ? 'yes' : 'no';
        const flags = record.flags.join('; ');
        lines.push(`| [${record.name}](${record.repo}) | \`${record.version}\` | ${verified} | ${flags} |`);
    }

    lines.push('');
    return `${lines.join('\n')}\n`;
}

module.exports = {
    MAX_ENTRY_BYTES,
    WASM_MAGIC,
    sha256Hex,
    scanEntry,
    detectDrift,
    formatReport,
};
