// repo-check — the marketplace's own consistency check. Run before every commit; it lives outside the plugins
// and is never installed.
//
//   node scripts/repo-check.mjs [<another marketplace dir> ...]
//
//   [CPY] a shared module that differs from its master. Plugins install on their own, so a module several of them
//         need is COPIED into each; the copies must stay one file. Master: ue-workstation/skills/ue-workstation/
//         scripts/mjs/<module>. Change the master, then copy it over every copy.
//   [VER] a plugin of a checked marketplace whose plugin.json has no `version` of the form 1.2.3, or whose marketplace
//         entry carries a `version` too (Claude Code takes the plugin.json's silently; one place only). The version
//         is what Claude Code compares to update a plugin, and what a project's session-start check compares to the
//         plugin.json on GitHub.
//   [BMP] a plugin of a checked marketplace with files changed against its repo's origin/main (committed, staged, unstaged or
//         untracked) and a `version` not above the one on origin/main: users would never get the change.
//   [DEP] a plugin.json dependency that is no plugin of the checked marketplaces
//   [DSC] a SKILL.md description over 1024 characters (the loader cuts it; the tail - often the triggers - is lost)
//   [MKT] a marketplace entry whose folder or plugin.json is missing, or whose description differs from the
//         plugin.json's (the marketplace list and the installed plugin then describe two different things)
//   [REF] a launcher that points at a file that is not there: a hooks.json command (${CLAUDE_PLUGIN_ROOT}/...),
//         a .cmd wrapper (%~dp0...), a bin/ shim ($(dirname "$0")/...). Such a hook fails silently in every session.
//
// The offline tests of the plugins are a separate run: node scripts/run-tests.mjs.
//
// Another marketplace dir (the private one) is checked the same way, its copies against THIS repo's masters,
// and its plugins count as known dependencies both ways. Exit 0 clean, 1 problems.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const Here = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MasterDir = join(Here, 'ue-workstation', 'skills', 'ue-workstation', 'scripts', 'mjs');
const SharedModules = ['ue-engine.mjs', 'ue-proc.mjs', 'ue-owner.mjs', 'ue-pyremote.mjs'];
const DescriptionLimit = 1024;
const SkipDirs = new Set(['.git', 'node_modules', '__pycache__', '.local', '.obsidian']);

const problems = [];
const say = (tag, where, what) => problems.push(`[${tag}] ${relative(Here, where) || '.'}: ${what}`);
// Line endings are git's business (.gitattributes), not a difference.
const text = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

function* walk(dir) {
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		if (SkipDirs.has(e.name)) continue;
		const p = join(dir, e.name);
		if (e.isDirectory()) yield* walk(p);
		else yield p;
	}
}

/** The marketplace's plugins: [{name, dir, manifest}] (manifest null when unreadable). */
function plugins(root) {
	const mkt = join(root, '.claude-plugin', 'marketplace.json');
	let entries = [];
	try {
		entries = JSON.parse(readFileSync(mkt, 'utf8')).plugins ?? [];
	} catch (e) {
		say('MKT', mkt, `unreadable (${e.message})`);
	}
	return entries.map((e) => {
		const dir = resolve(root, e.source ?? '');
		const pj = join(dir, '.claude-plugin', 'plugin.json');
		let manifest = null;
		if (!existsSync(pj)) say('MKT', mkt, `${e.name}: no ${relative(Here, pj)}`);
		else {
			try {
				manifest = JSON.parse(readFileSync(pj, 'utf8'));
			} catch (err) {
				say('MKT', pj, `unreadable (${err.message})`);
			}
		}
		if (manifest && e.description && manifest.description && e.description !== manifest.description) {
			say('MKT', mkt, `${e.name}: the description differs from ${relative(Here, pj)} - copy the plugin.json's over it`);
		}
		return { name: e.name, dir, manifest, pj, entryVersion: e.version };
	});
}

/** The `description:` value of a SKILL.md front matter: one line, or a folded `>` / literal `|` block. */
function description(skillMd) {
	const m = text(skillMd).match(/^---\n([\s\S]*?)\n---/);
	const lines = m?.[1].split('\n') ?? [];
	const i = lines.findIndex((l) => l.startsWith('description:'));
	if (i < 0) return null;
	const head = lines[i].slice('description:'.length).trim();
	if (!/^[>|][-+]?$/.test(head)) return head;
	const body = [];
	for (const l of lines.slice(i + 1)) {
		if (l.trim() && !/^\s/.test(l)) break;
		body.push(l.trim());
	}
	return body.join(head.startsWith('>') ? ' ' : '\n').trim();
}

/** [major, minor, patch] of a version string 1.2.3, or null. */
function semver(v) {
	const m = typeof v === 'string' && v.match(/^(\d+)\.(\d+)\.(\d+)$/);
	return m ? m.slice(1).map(Number) : null;
}
const above = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** git in the repo `root`; null when git or the ref is not there (no clone, a shallow CI checkout without origin/main). */
function git(root, ...args) {
	try {
		return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
	} catch {
		return null;
	}
}
const bases = new Map();
const baseOf = (root) => {
	if (!bases.has(root)) bases.set(root, git(root, 'rev-parse', '--verify', '-q', 'origin/main') ? 'origin/main' : null);
	return bases.get(root);
};

/** [BMP]: files of the plugin changed against its repo's origin/main, version not raised above origin/main's. */
function bumpCheck(root, p) {
	const Base = baseOf(root);
	if (!Base) return;
	const dir = relative(root, p.dir).replace(/\\/g, '/');
	const changed = (git(root, 'diff', '--name-only', Base, '--', dir) ?? '') + (git(root, 'ls-files', '--others', '--exclude-standard', '--', dir) ?? '');
	if (!changed.trim()) return;
	let before = null;
	try {
		before = semver(JSON.parse(git(root, 'show', `${Base}:${dir}/.claude-plugin/plugin.json`) ?? 'null')?.version);
	} catch {}
	const now = semver(p.manifest.version);
	// A plugin new on origin/main, or the first versioned commit: nothing to compare with.
	if (!before || !now) return;
	if (above(now, before) <= 0) say('BMP', p.pj, `files changed against ${Base}, but "version" ${p.manifest.version} is not above ${before.join('.')} - raise it`);
}

const roots = [Here, ...process.argv.slice(2).map((a) => resolve(a))];
const all = roots.map((r) => ({ root: r, plugins: plugins(r) }));
const known = new Set(all.flatMap((m) => m.plugins.map((p) => p.name)));
const masters = Object.fromEntries(SharedModules.map((m) => [m, text(join(MasterDir, m))]));

for (const { root, plugins: list } of all) {
	for (const p of list) {
		if (p.manifest) {
			// The version is set by hand and raised with every change (see [BMP]): Claude Code updates a plugin only
			// when it changes, and a project compares it with the plugin.json on GitHub. Every checked marketplace.
			if (!semver(p.manifest.version)) say('VER', p.pj, `no "version" of the form 1.2.3 - add one`);
			if (p.entryVersion !== undefined) {
				say('VER', join(root, '.claude-plugin', 'marketplace.json'), `${p.name}: the entry carries "version" - keep it in plugin.json only`);
			}
			bumpCheck(root, p);
			for (const d of p.manifest.dependencies ?? []) {
				const name = typeof d === 'string' ? d : d?.name;
				if (!known.has(name)) say('DEP', p.pj, `depends on "${name}", which no checked marketplace has`);
			}
		}
	}
	for (const f of walk(root)) {
		const base = f.slice(f.lastIndexOf(f.includes('\\') ? '\\' : '/') + 1);
		if (SharedModules.includes(base) && dirname(f) !== MasterDir && text(f) !== masters[base]) {
			say('CPY', f, `differs from the master ue-workstation/.../${base} - copy the master over it`);
		}
		// Launchers: the file each one starts must exist.
		const missing = (target) => { if (!existsSync(target)) say('REF', f, `points at ${relative(root, target)}, which does not exist`); };
		if (base === 'hooks.json' && /[\\/]hooks$/.test(dirname(f))) {
			const pluginRoot = dirname(dirname(f));
			const commands = [];
			const collect = (v) => {
				if (Array.isArray(v)) v.forEach(collect);
				else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) (k === 'command' && typeof x === 'string' ? commands.push(x) : collect(x));
			};
			try {
				collect(JSON.parse(readFileSync(f, 'utf8')));
			} catch (e) {
				say('REF', f, `unreadable (${e.message})`);
			}
			for (const c of commands) for (const m of c.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}([^"'\s]+)/g)) missing(join(pluginRoot, m[1]));
		} else if (base.endsWith('.cmd')) {
			for (const m of text(f).matchAll(/%~dp0([^"\s%]+\.(?:mjs|py|js|ps1|cmd))/gi)) missing(join(dirname(f), m[1]));
		} else if (/[\\/]bin$/.test(dirname(f)) && !base.includes('.')) {
			for (const m of text(f).matchAll(/\$\(dirname "\$0"\)\/([^"\s]+)/g)) missing(join(dirname(f), m[1]));
		}
		if (base === 'SKILL.md') {
			const d = description(f);
			if (d && d.length > DescriptionLimit) say('DSC', f, `description is ${d.length} characters (limit ${DescriptionLimit})`);
		}
	}
}

for (const p of problems) console.log(p);
console.log(problems.length ? `repo-check: ${problems.length} problem(s)` : `repo-check: ok (${known.size} plugins in ${roots.length} marketplace(s))`);
process.exitCode = problems.length ? 1 : 0;
