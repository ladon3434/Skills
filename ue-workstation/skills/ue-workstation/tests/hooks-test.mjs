// Fixture tests for the hooks in ../hooks — decision bugs no schema check can see. Offline and hermetic: temp git
// repositories, a synthetic process list (UE_WS_PROC_FIXTURE) in place of a live editor, a fake clang-format.
// Run: node tests/hooks-test.mjs   (or scripts\hooks-test.cmd). Non-zero exit on any mismatch.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitCalls, treeWriter } from '../hooks/no-tree-git-editor-open.mjs';
import { decide } from '../hooks/project-writes.mjs';
import { dropBodies, violation } from '../hooks/git-policy.mjs';
import { isProjectCpp } from '../hooks/format-after-edit.mjs';
import { GuiEditor, HeadlessEditor } from '../scripts/mjs/ue-proc.mjs';
import { classify } from '../hooks/editor-guard.mjs';
import { wire } from '../scripts/mjs/install-editor-guard.mjs';
import { staleModules } from '../hooks/session-state.mjs';
import { lintProject } from '../scripts/mjs/skill-lint.mjs';
import { movedToBackground, unboundedHint } from '../hooks/unbounded-wait-guard.mjs';
import { cardText, currentTurn, stateClaims, unbacked } from '../hooks/state-claim-guard.mjs';

const Hooks = join(dirname(dirname(fileURLToPath(import.meta.url))), 'hooks');
let pass = 0;
const fails = [];
const check = (got, want, label) => {
	if (JSON.stringify(got) === JSON.stringify(want)) { pass++; console.log(`  ok   ${label}`); }
	else { fails.push(label); console.log(`  FAIL ${label} (want ${JSON.stringify(want)}, got ${JSON.stringify(got)})`); }
};

/** Run one hook with a payload (object or raw string); returns {code, stdout, stderr}. */
function runHook(name, payload, env = {}) {
	const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
	const r = spawnSync(process.execPath, [join(Hooks, name)], {
		input, encoding: 'utf8', windowsHide: true, env: { ...process.env, UE_GUARD_STATE_DIR: join(tmp, 'guard-state'), ...env },
	});
	return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

const tmp = mkdtempSync(join(tmpdir(), 'uews-hooks-'));
// A git hook running this suite exports GIT_DIR & co.; the fixture repositories must not inherit them.
const gitEnv = { ...process.env };
for (const k of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE', 'GIT_PREFIX']) delete gitEnv[k];
const git = (...args) => spawnSync('git', args, { encoding: 'utf8', windowsHide: true, env: gitEnv });
try {
	// ---- no-tree-git-editor-open: pure parser ------------------------------------------------------------------
	console.log('\n--- no-tree-git-editor-open: parser ---');
	const writers = (cmd) => gitCalls(cmd).map(treeWriter).filter(Boolean);
	check(writers('git pull --rebase'), ['pull'], 'pull');
	check(writers('git commit -m "no git pull; here"'), [], 'the words inside a quoted message are not a call');
	check(writers('git fetch && git pull'), ['pull'], 'a pull after another command');
	check(writers('& git -c core.x=y pull'), ['pull'], 'PowerShell call operator and -c option');
	check(writers('git status\ngit pull'), ['pull'], 'a multi-line command');
	check(writers('git reset HEAD~1'), [], 'a plain reset passes');
	check(writers('git reset --hard origin/main'), ['reset --hard'], 'reset --hard');
	check(writers('git stash'), ['stash'], 'a bare stash');
	check(writers('git stash list'), [], 'stash list passes');
	check(writers('git stash pop'), ['stash pop'], 'stash pop');
	check(writers('git restore --staged a.cpp'), [], 'restore --staged touches the index only');
	check(writers('git restore a.cpp'), ['restore'], 'restore of a file');
	check(writers('git submodule update --init'), ['submodule update'], 'submodule update');
	check(writers('git log --oneline -3; git diff --stat'), [], 'log and diff pass');
	check(writers('"C:\\Program Files\\Git\\cmd\\git.exe" checkout main'), ['checkout'], 'full path to git.exe');
	check(gitCalls('git -C "D:/My Proj" pull')[0]?.dir, 'D:/My Proj', '-C with a quoted path');
	check(writers('git checkout -b topic; git switch -c other'), [], 'a new branch at HEAD writes no file');
	check(writers('git checkout -b topic origin/main'), ['checkout'], 'a new branch from another start point rewrites the tree');
	check(writers('git switch -C topic main'), ['switch'], 'switch -C with a start point');
	check(writers('timeout 600 git pull'), ['pull'], 'git after a timeout prefix');
	check(writers('$out = git pull 2>&1'), ['pull'], 'git assigned to a PowerShell variable');
	check(writers('if (Test-Path x) { git pull }'), ['pull'], 'git inside a PowerShell block');
	check(writers('git fetch && if true; then git pull; fi'), ['pull'], 'git after a shell keyword');
	check(writers('cmd //c "git pull"'), ['pull'], 'git inside cmd /c');
	check(writers('bash -c "git pull"'), ['pull'], 'git inside bash -c');
	check(writers('powershell -Command "git reset --hard"'), ['reset --hard'], 'git inside powershell -Command');
	check(writers('echo "git pull"'), [], 'a quoted mention after echo is not a call');
	check(writers('rg "git pull" docs'), [], 'a search for the words is not a call');
	check(writers('if ($x) { git checkout -b feat }'), [], 'a new branch inside a block still passes');
	check(writers('git reset --har'), ['reset --hard'], 'an abbreviated long option');
	check(writers('git reset --soft HEAD~1'), [], 'reset --soft passes');
	check(writers('git stash -m list'), ['stash'], 'the value of -m is not the stash verb');
	check(writers('git lfs pull'), ['lfs pull'], 'lfs pull');
	check(writers('git lfs ls-files'), [], 'lfs ls-files passes');
	check(writers('gh pr checkout 12'), ['pr checkout (gh)'], 'gh pr checkout');
	check(writers('gh pr view 12'), [], 'gh pr view passes');
	check(writers('git apply fix.patch'), ['apply'], 'apply');
	check(writers('git apply --check fix.patch'), [], 'apply --check passes');
	check(writers('git read-tree -u HEAD'), ['read-tree -u'], 'read-tree -u');
	check(gitCalls('cd Game && git pull')[0]?.cd, 'Game', 'a cd earlier in the line is the folder of the call');

	// ---- no-tree-git-editor-open: end to end over temp repos ---------------------------------------------------
	console.log('\n--- no-tree-git-editor-open: end to end ---');
	const open = join(tmp, 'open'), closed = join(tmp, 'closed'), plugsrc = join(tmp, 'plugsrc');
	for (const d of [open, closed, plugsrc]) { mkdirSync(d, { recursive: true }); git('init', '-q', d); }
	git('-C', plugsrc, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
	git('-C', open, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', plugsrc, 'Plug');
	const fixture = join(tmp, 'procs.json');
	writeFileSync(fixture, JSON.stringify([
		{ image: GuiEditor, pid: 4242, cmd: `"C:\\UE\\Engine\\Binaries\\Win64\\${GuiEditor}" "${join(open, 'Fake.uproject')}"` },
		{ image: HeadlessEditor, pid: 4343, cmd: null },
	]));
	const headlessFixture = join(tmp, 'procs-headless.json');
	writeFileSync(headlessFixture, JSON.stringify([
		{ image: HeadlessEditor, pid: 5151, cmd: `${HeadlessEditor} ${join(open, 'Fake.uproject')} -unattended` },
	]));
	const ng = (cmd, cwd, env = { UE_WS_PROC_FIXTURE: fixture }) => {
		const r = runHook('no-tree-git-editor-open.mjs', { tool_input: { command: cmd }, cwd }, env);
		return r.code === 2 ? 'block' : r.code === 0 ? 'allow' : `exit ${r.code}`;
	};
	check(ng('git pull --rebase', open), 'block', 'pull in a project whose GUI editor is open');
	check(ng(`git -C "${open}" pull --ff-only`, closed), 'block', 'pull -C into that project');
	check(ng('git pull', closed), 'allow', 'pull in a project with no editor');
	check(ng('git status', open), 'allow', 'status passes');
	check(ng('git fetch origin', open), 'allow', 'fetch passes');
	check(ng('git status && git checkout main', open), 'block', 'a reader first, a writer after');
	check(ng(`git -C "${join(open, 'Plug')}" reset --hard`, closed), 'block', 'reset --hard in its submodule');
	check(ng('git reset --hard', open, { UE_WS_PROC_FIXTURE: headlessFixture }), 'block', 'a headless editor of the project blocks too');
	check(ng('git reset --hard', open, { UE_WS_PROC_FIXTURE: join(tmp, 'missing.json') }), 'allow', 'a failed process query fails open');
	check(ng('git pull', join(tmp, 'not-a-repo')), 'allow', 'not a repository fails open');
	check(runHook('no-tree-git-editor-open.mjs', 'not json').code, 0, 'an unreadable payload fails open');
	const msg = runHook('no-tree-git-editor-open.mjs', { tool_input: { command: 'git pull' }, cwd: open }, { UE_WS_PROC_FIXTURE: fixture }).stderr;
	check(/GUI editor pid 4242/.test(msg) && /ask them to close it/.test(msg), true, 'the refusal names the editor and the way out');

	// ---- git-policy ----------------------------------------------------------------------------------------------
	console.log('\n--- git-policy ---');
	const bad = (cmd) => gitCalls(dropBodies(cmd)).map(violation).filter(Boolean).length > 0;
	check(bad('git add Source/A.cpp Source/A.h'), false, 'add of named paths passes');
	check(bad('git add -A'), true, 'add -A');
	check(bad('git add .'), true, 'add .');
	check(bad('git add -- .'), true, 'add -- .');
	check(bad('git add -u'), true, 'add -u without paths');
	check(bad('git add -u Source/A.cpp'), false, 'add -u with a path passes');
	check(bad('git commit -F msg.txt -- Source/A.cpp'), false, 'commit -F with paths passes');
	check(bad('git commit -am "x"'), true, 'commit -am');
	check(bad('git commit --amend --no-edit'), true, 'commit --amend');
	check(bad('git commit -n -m x'), true, 'commit -n skips hooks');
	check(bad('git commit --no-verify -m x'), true, '--no-verify');
	check(bad('git push'), false, 'a plain push passes');
	check(bad('git push -n origin main'), false, 'push -n is a dry run, passes');
	check(bad('git push --force-with-lease'), true, 'force-with-lease');
	check(bad('git push -f origin main'), true, 'push -f');
	check(bad('git push origin +main'), true, '+refspec');
	check(bad('git push origin :old'), true, 'delete refspec');
	check(bad('git push --delete origin old'), true, 'push --delete');
	check(bad('git reset --hard HEAD'), true, 'reset --hard');
	check(bad('git reset HEAD~1'), false, 'a plain reset passes');
	check(bad('git clean -fd'), true, 'clean -fd');
	check(bad('git checkout -- .'), true, 'checkout of the whole tree');
	check(bad('git checkout main'), false, 'checkout of a branch passes');
	check(bad('git restore .'), true, 'restore .');
	check(bad('git restore Source/A.cpp'), false, 'restore of one file passes');
	check(bad('git branch -D topic'), true, 'branch -D');
	check(bad('git branch -d topic'), false, 'branch -d passes');
	check(bad('git stash clear'), true, 'stash clear');
	check(bad('git add ./'), true, 'add ./ is the whole tree');
	check(bad('git add -vA'), true, 'add -vA');
	check(bad('git commit --amen'), true, 'an abbreviated --amend');
	check(bad('git push --forc origin main'), true, 'an abbreviated --force');
	check(bad('git reset --har'), true, 'an abbreviated --hard');
	check(bad('git checkout -f main'), true, 'checkout -f');
	check(bad('git switch --discard-changes main'), true, 'switch --discard-changes');
	check(bad('git switch main'), false, 'a plain switch passes');
	check(bad('git -c core.hooksPath=/dev/null commit -m x'), true, 'hooks switched off through -c');
	check(bad('timeout 60 git add -A'), true, 'a prefix does not hide the call');
	check(bad('git commit -m "--no-verify is forbidden"'), false, 'a message that names an option is text');
	check(bad('git commit -m "x" -- Source/A.cpp'), false, 'a commit with a message and paths passes');
	check(bad('git commit -F - <<EOF\nnever git add . here\nEOF'), false, 'a heredoc body is text, not a call');
	const gpol = (env) => runHook('git-policy.mjs', { tool_input: { command: 'git add -A' } }, env);
	check(gpol({ UE_WS_GIT_POLICY: '' }).code, 0, 'switched off without UE_WS_GIT_POLICY=1 (plugin default)');
	const on = gpol({ UE_WS_GIT_POLICY: '1' });
	check(on.code === 2 && /! <command>/.test(on.stderr), true, 'on: blocks with the way out');
	check(runHook('git-policy.mjs', 'not json', { UE_WS_GIT_POLICY: '1' }).code, 0, 'an unreadable payload fails open');

	// ---- format-after-edit ---------------------------------------------------------------------------------------
	console.log('\n--- format-after-edit ---');
	check(isProjectCpp('C:/P/Source/Game/A.cpp'), true, 'a project source');
	check(isProjectCpp('C:/P/Plugins/X/Source/X/Public/A.h'), true, 'a plugin source');
	check(isProjectCpp('C:/P/Intermediate/Source/A.cpp'), false, 'a generated tree is skipped');
	check(isProjectCpp('C:/P/Source/ThirdParty/lib/a.h'), false, 'vendored ThirdParty is skipped');
	check(isProjectCpp('C:/P/Source/Game/Game.Build.cs'), false, 'not C++');
	const src = join(tmp, 'fmtproj', 'Source', 'X.cpp');
	mkdirSync(dirname(src), { recursive: true });
	writeFileSync(join(tmp, 'fmtproj', 'P.uproject'), '{}');
	const fmtCwd = join(tmp, 'fmtproj');
	mkdirSync(join(tmp, 'proj'), { recursive: true }); // the fixture project of the tests further down
	const rewriting = join(tmp, 'fmt-rewrite.mjs'), noop = join(tmp, 'fmt-noop.mjs');
	writeFileSync(rewriting, "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv.at(-1), 'int main() {}\\n');\n");
	writeFileSync(noop, '// already formatted\n');
	writeFileSync(src, 'int  main(){}\n');
	let r = runHook('format-after-edit.mjs', { cwd: fmtCwd, tool_input: { file_path: src } }, { UE_WS_CLANG_FORMAT: rewriting });
	check([r.code, /STALE/.test(r.stdout) && /"additionalContext"/.test(r.stdout)], [0, true], 'formatter rewrote the file -> notice as additionalContext');
	check(readFileSync(src, 'utf8'), 'int main() {}\n', 'and the file is formatted');
	r = runHook('format-after-edit.mjs', { cwd: fmtCwd, tool_input: { file_path: src } }, { UE_WS_CLANG_FORMAT: noop });
	check([r.code, r.stdout], [0, ''], 'already formatted -> silent');
	r = runHook('format-after-edit.mjs', { cwd: fmtCwd, tool_input: { file_path: src } }, { UE_WS_CLANG_FORMAT: join(tmp, 'no-such-formatter.exe') });
	check([r.code, r.stdout], [0, ''], 'no formatter -> fails open, silent');
	const alien = join(tmp, 'elsewhere', 'Source', 'Y.cpp');
	mkdirSync(dirname(alien), { recursive: true });
	writeFileSync(alien, 'int  other(){}\n');
	r = runHook('format-after-edit.mjs', { cwd: fmtCwd, tool_input: { file_path: alien } }, { UE_WS_CLANG_FORMAT: rewriting });
	check([r.stdout, readFileSync(alien, 'utf8')], ['', 'int  other(){}\n'], 'a source outside this project is left as it is');
	const argsLog = join(tmp, 'fmt-args.txt'), recording = join(tmp, 'fmt-record.mjs');
	writeFileSync(recording, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));
`);
	runHook('format-after-edit.mjs', { cwd: fmtCwd, tool_input: { file_path: src } }, { UE_WS_CLANG_FORMAT: recording });
	check(JSON.parse(readFileSync(argsLog, 'utf8')).includes('--fallback-style=none'), true, 'no .clang-format -> no LLVM fallback (--fallback-style=none)');

	// ---- project-writes ------------------------------------------------------------------------------------------
	console.log('\n--- project-writes ---');
	const ctx = { project: 'C:\\Projects\\Game', configDir: 'C:/Users/me/.claude', extraRoots: ['F:/Library'] };
	check(decide('C:\\Projects\\Game\\Source\\A.cpp', ctx), 'allow', 'inside the project');
	check(decide('Docs/probe.md', ctx), 'allow', 'a relative path inside the project');
	check(decide('C:/Windows/Temp/x.md', ctx), 'ask', 'outside the project asks');
	check(decide('C:/Projects/Game/../Other/x.md', ctx), 'ask', 'a ..-escape asks');
	check(decide('C:/Projects/Game2/x.md', ctx), 'ask', 'a sibling whose name extends the project asks');
	check(decide('C:/Projects/Game/Binaries/Win64/x.dll', ctx), null, 'a generated tree gets no decision');
	check(decide('/c/Users/me/.claude/skills/x/SKILL.md', ctx), 'allow', 'the Claude config dir (msys spelling)');
	check(decide('C:/Users/me/AppData/Local/Temp/claude/abc/scratch.txt', ctx), 'allow', 'an agent scratch folder');
	check(decide('F:/Library/Pack/readme.txt', ctx), 'allow', 'an extra root from UE_WS_WRITE_ROOTS');
	check(decide('C:/Users/me/.claude/settings.json', ctx), 'ask', 'the user settings are asked about');
	check(decide('C:/Projects/Game/.claude/settings.local.json', ctx), 'ask', 'the project settings too');
	check(decide('C:/Projects/Game/.mcp.json', ctx), 'ask', 'and the MCP server list');
	check(decide('C:/Users/me/.claude/plugins/cache/x/hooks/guard.mjs', ctx), 'ask', 'an installed plugin is asked about');
	check(decide('C:/Projects/Game/.claude/hooks/pre.mjs', ctx), 'ask', 'a project hook is asked about');
	check(decide('C:/Users/me/.claude/projects/p/memory/note.md', ctx), 'allow', 'memory in the config dir is still allowed');
	const pw = (file, event) => runHook('project-writes.mjs', { hook_event_name: event, tool_input: { file_path: file } },
		{ CLAUDE_PROJECT_DIR: 'C:\\Projects\\Game', UE_WS_WRITE_ROOTS: '', UE_WS_PROJECT_WRITES: '1' }).stdout;
	const pwOff = runHook('project-writes.mjs', { hook_event_name: 'PreToolUse', tool_input: { file_path: 'C:/Projects/Game/a.txt' } },
		{ CLAUDE_PROJECT_DIR: 'C:\\Projects\\Game', UE_WS_PROJECT_WRITES: '' }).stdout;
	check(pwOff, '', 'switched off without UE_WS_PROJECT_WRITES=1 (plugin default)');
	check(/"permissionDecision":"allow"/.test(pw('C:/Projects/Game/a.txt', 'PreToolUse')), true, 'PreToolUse allow JSON');
	check(/"permissionDecision":"ask"/.test(pw('C:/Elsewhere/a.txt', 'PreToolUse')), true, 'PreToolUse ask JSON');
	check(/"behavior":"allow"/.test(pw('C:/Projects/Game/.claude/docs/known-hazards.md', 'PermissionRequest')), true, 'PermissionRequest allow inside .claude');
	check(/"behavior":"allow"/.test(pw('C:/Projects/Game/.claude/settings.json', 'PermissionRequest')), false, 'but not for the settings: the dialog stays');
	check(pw('C:/Elsewhere/a.txt', 'PermissionRequest'), '', 'PermissionRequest outside says nothing (the dialog shows)');

	// ---- subagent-engine-root ------------------------------------------------------------------------------------
	console.log('\n--- subagent-engine-root ---');
	const fakeEngine = join(tmp, 'UE_9.9');
	mkdirSync(join(fakeEngine, 'Engine', 'Build'), { recursive: true });
	writeFileSync(join(fakeEngine, 'Engine', 'Build', 'Build.version'), JSON.stringify({ MajorVersion: 9, MinorVersion: 9, PatchVersion: 1 }));
	const proj = join(tmp, 'proj');
	writeFileSync(join(proj, 'Proj.uproject'), JSON.stringify({ EngineAssociation: '9.9' }));
	r = runHook('subagent-engine-root.mjs', { hook_event_name: 'SubagentStart' }, { CLAUDE_PROJECT_DIR: proj, UNREAL_HOME: fakeEngine });
	check(/Unreal Engine 9\.9\.1 root on this machine/.test(r.stdout) && r.stdout.includes('Proj.uproject'), true, 'the engine root and the project reach the subagent');
	r = runHook('subagent-engine-root.mjs', { hook_event_name: 'SubagentStart' }, { CLAUDE_PROJECT_DIR: proj, UNREAL_HOME: '', UE_VERSION: '0.1' });
	check([r.code, r.stdout], [0, ''], 'no engine found -> silent');

	// ---- fork-context-guard --------------------------------------------------------------------------------------
	console.log('\n--- fork-context-guard ---');
	const turn = (tokens, extra = {}) => JSON.stringify({ type: 'assistant', ...extra,
		message: { usage: { input_tokens: 2, cache_read_input_tokens: tokens - 2, cache_creation_input_tokens: 0 } } });
	const transcript = (lines) => { const p = join(tmp, `t${Math.random().toString(36).slice(2)}.jsonl`); writeFileSync(p, lines.join('\n') + '\n'); return p; };
	const fork = (path, type = 'fork') => ({ tool_name: 'Agent', tool_input: { subagent_type: type, prompt: 'x' }, transcript_path: path });
	const big = transcript(['{"cut line', turn(50000), turn(200000), turn(900000, { isSidechain: true })]);
	r = runHook('fork-context-guard.mjs', fork(big));
	check([r.code, /200k tokens/.test(r.stderr)], [2, true], 'a fork from a 200k context is refused (the sidechain turn is ignored)');
	r = runHook('fork-context-guard.mjs', fork(transcript([turn(200000), turn(90000)])));
	check(r.code, 0, 'a fork from a 90k context passes');
	r = runHook('fork-context-guard.mjs', fork(big, 'general-purpose'));
	check(r.code, 0, 'a fresh agent passes whatever the context');
	r = runHook('fork-context-guard.mjs', fork(big), { UE_WS_FORK_MAX_CONTEXT: '0' });
	check(r.code, 0, 'UE_WS_FORK_MAX_CONTEXT=0 turns the guard off');
	r = runHook('fork-context-guard.mjs', fork(big), { UE_WS_FORK_MAX_CONTEXT: '300000' });
	check(r.code, 0, 'a raised limit lets the fork through');
	r = runHook('fork-context-guard.mjs', fork(join(tmp, 'missing.jsonl')));
	check(r.code, 0, 'no transcript -> fail open');

	// ---- unbounded-wait-guard ------------------------------------------------------------------------------------
	console.log('\n--- unbounded-wait-guard ---');
	const bounded = (tool, cmd) => unboundedHint(tool, cmd) === null;
	check(bounded('Bash', 'until grep -qE "READY|ERROR" "$F"; do sleep 5; done; tail -6 "$F"'), false, 'a wait loop with no bound is refused');
	check(bounded('Bash', 'scripts/session-start.cmd 2>&1 | tail -3'), false, 'a background script with no bound is refused');
	check(bounded('Bash', 'timeout 600 bash -c "until grep -q READY f; do sleep 5; done"'), true, 'a loop under timeout passes');
	check(bounded('Bash', 'cd x && timeout -k 5 300s scripts/compile.cmd'), true, 'timeout with options after a separator');
	check(bounded('Bash', 'git log | grep timeout'), false, 'the word timeout is not a bound');
	check(bounded('Bash', 'node server.mjs # unbounded-ok: the dashboard server'), true, 'a server marked unbounded-ok');
	check(bounded('PowerShell', 'timeout 600 node x.mjs'), false, 'timeout.exe in PowerShell is a sleep');
	check(bounded('PowerShell', 'Start-Job { x } | Wait-Job -Timeout 600'), true, 'a PowerShell -Timeout');
	check(bounded('PowerShell', 'Invoke-WebRequest http://x -timeoutsec 30'), true, 'PowerShell parameters are case-insensitive');
	check(bounded('PowerShell', "bash -c 'timeout 600 node x.mjs'"), true, 'bash timeout from PowerShell');
	check(movedToBackground({ stdout: '', interrupted: false, backgroundTaskId: 'b1', timedOutAfterMs: 15000 }), true, 'a command the client moved to the background');
	check(movedToBackground({ stdout: '{"backgroundTaskId":"b1","timedOutAfterMs":15000} was moved', stderr: '' }), false, 'output that only quotes the mark is not a move');
	const bg = (tool, command, b = true) => ({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command, run_in_background: b } });
	r = runHook('unbounded-wait-guard.mjs', bg('Bash', 'until grep -q READY f; do sleep 5; done'));
	check([r.code, /unbounded-ok/.test(r.stderr)], [2, true], 'end to end: an unbounded background loop is refused, the opt-out named');
	r = runHook('unbounded-wait-guard.mjs', bg('Bash', 'until grep -q READY f; do sleep 5; done', false));
	check(r.code, 0, 'a foreground call is not judged');
	r = runHook('unbounded-wait-guard.mjs', bg('Bash', 'until grep -q READY f; do sleep 5; done'), { UE_WS_WAIT_GUARD: '0' });
	check(r.code, 0, 'UE_WS_WAIT_GUARD=0 turns it off');
	r = runHook('unbounded-wait-guard.mjs', 'not json "run_in_background":true');
	check(r.code, 0, 'unreadable payload: fail open');
	r = runHook('unbounded-wait-guard.mjs', { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: { stdout: '', backgroundTaskId: 'b2', timedOutAfterMs: 120000 } });
	check(/NO TIME LIMIT/.test(JSON.parse(r.stdout || '{}').hookSpecificOutput?.additionalContext ?? ''), true, 'end to end: the moved command is named to the agent');

	// ---- state-claim-guard ---------------------------------------------------------------------------------------
	console.log('\n--- state-claim-guard ---');
	const kinds = (t, n) => stateClaims(t, n).map((c) => c.kind);
	check(kinds('Окно Ромы взяло Стадион. Если правим одновременно, правки столкнутся.'), [], 'who holds what is no claim');
	check(kinds('Изменения в Skills пока не закоммичены, ждём твоей команды.'), [], 'a git state is no claim');
	check(kinds('Иконки классов в Hotel сделаны.'), ['state'], 'a done-claim with a subject');
	check(kinds('Все комнаты сейчас на Э1, ни одна не сдана.'), ['state'], 'rooms said not passed, now');
	check(kinds('Шаг сделан, когда человек, который его ведёт, отметил его выполненным.'), [], 'how the machine works is no claim');
	check(kinds('Если задачу кто-то взял, рядом будет «взял Рома».'), [], 'a condition is no claim');
	check(kinds('ID-4185 is done, Alex said.', ['Alex']), ['state'], 'English, a task id and a configured name');
	check(kinds('Жду твоего ответа по задаче.'), [], 'waiting on the person is no claim');
	check(kinds('Сделал ревью кода, вот что нашёл.'), [], 'no subject, no claim');
	check(kinds('```\nID-4185 held by Alex\n```'), [], 'a quoted block is not said');
	check(kinds('Everything builds and all tests pass.'), ['build'], 'build and tests, English');
	check(kinds('Проект собирается, тесты проходят.'), ['build'], 'build and tests, Russian');
	check(kinds('Сборка прошла без ошибок.'), ['build'], 'the build passed, Russian');
	check(kinds('Before saying it builds, run the build.'), [], 'an instruction about building is no claim');
	check(kinds('I did not build it, so I cannot say it compiles.'), [], 'a sentence that says it is unverified');
	check(kinds('Не проверял, собирается ли проект.'), [], 'unverified, Russian');
	const buildClaim = [{ sentence: 'it builds', kind: 'build' }];
	const stateClaim = [{ sentence: 'ID-1 is done', kind: 'state' }];
	check(unbacked(buildClaim, ['git status']).length, 1, 'a git read does not back a build claim');
	check(unbacked(buildClaim, ['"C:/UE/Engine/Build/BatchFiles/Build.bat" GameEditor Win64 Development -Project=x']).length, 0, 'Build.bat backs a build claim');
	check(unbacked(buildClaim, ['Utils/increment-compile.cmd']).length, 0, 'increment-compile backs a build claim');
	check(unbacked(buildClaim, ['scripts/ue-compile.cmd']).length, 0, 'the ue-build-test compile script backs a build claim');
	check(unbacked(buildClaim, ['Utils/run-tests.cmd -Fast']).length, 0, 'run-tests backs a test claim');
	check(unbacked(stateClaim, ['git -C sub log -n 5']).length, 0, 'git -C log backs a state claim');
	check(unbacked(stateClaim, ['ls Tasks', 'cat Tasks/ID-1.md']).length, 1, 'reading the record is not a check');
	check(unbacked(buildClaim, ['tools/verify.cmd'], /verify\.cmd/i).length, 0, 'UE_WS_STATE_CHECKS adds a project check');
	const tl = [
		{ type: 'user', message: { content: 'old question' } },
		{ type: 'assistant', message: { content: [{ type: 'tool_use', input: { command: 'git log' } }] } },
		{ type: 'user', message: { content: '<task-notification>agent: ID-4185 claimed</task-notification>' } },
		{ type: 'user', toolUseResult: {}, message: { content: [{ type: 'tool_result', content: 'x' }] } },
		{ type: 'assistant', message: { content: [{ type: 'text', text: 'Окно Ромы держит Стадион, ждём.' }] } },
	].map((x) => JSON.stringify(x)).join('\n');
	const ct = currentTurn(tl);
	check([ct.commands, ct.reply], [[], 'Окно Ромы держит Стадион, ждём.'], "an earlier turn's check does not count; the reply of this turn");
	const tlo = [
		{ type: 'user', origin: { kind: 'human' }, message: { content: 'build and test it' } },
		{ type: 'assistant', message: { content: [{ type: 'tool_use', input: { command: 'timeout 900 Utils/increment-compile.cmd' } }] } },
		{ type: 'user', origin: { kind: 'task-notification' }, message: { content: '<task-notification>build done</task-notification>' } },
		{ type: 'user', origin: { kind: 'peer' }, message: { content: 'a subagent report' } },
		{ type: 'user', isMeta: true, message: { content: 'Stop hook feedback: …' } },
		{ type: 'assistant', message: { content: [{ type: 'text', text: 'Everything builds.' }] } },
	].map((x) => JSON.stringify(x)).join('\n');
	const cto = currentTurn(tlo);
	check([cto.commands.length, cto.reply], [1, 'Everything builds.'], "a notice, a report and hook feedback do not start a turn; the person's message does");
	check(cardText({ questions: [{ question: 'Q?', options: [{ label: 'A', description: 'd' }] }] }), 'Q?\nA. d', 'a card is its question and options');
	const sc = (cmd, reply) => {
		const p = join(tmp, `sc${Math.random().toString(36).slice(2)}.jsonl`);
		const lines = [{ type: 'user', message: { content: 'build it' } }];
		if (cmd) lines.push({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: cmd } }] } });
		lines.push({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } });
		writeFileSync(p, lines.map((x) => JSON.stringify(x)).join('\n') + '\n');
		return p;
	};
	const stop = (path, active = false, extra = {}) => ({ hook_event_name: 'Stop', session_id: 'SID-SC', transcript_path: path, stop_hook_active: active, ...extra });
	const noBuild = sc('', 'Everything builds and all tests pass.');
	r = runHook('state-claim-guard.mjs', stop(noBuild));
	check([r.code, /STATE CLAIM WITHOUT A FRESH CHECK/.test(r.stderr)], [2, true], 'end to end: "it builds" with no build in the turn is sent back');
	r = runHook('state-claim-guard.mjs', stop(noBuild, true));
	check(r.code, 0, 'the second Stop of the same turn passes');
	r = runHook('state-claim-guard.mjs', stop(sc('Utils/increment-compile.cmd', 'Everything builds.')));
	check(r.code, 0, 'a build claim after a build of this turn passes');
	r = runHook('state-claim-guard.mjs', stop(sc('', 'Жду твоего ответа по задаче.'), false, { last_assistant_message: 'Стадион уже сделан, Рома его закоммитил.' }));
	check(r.code, 2, "the client's last_assistant_message is judged");
	r = runHook('state-claim-guard.mjs', stop(noBuild), { UE_WS_STATE_GUARD: '0' });
	check(r.code, 0, 'UE_WS_STATE_GUARD=0 turns it off');
	r = runHook('state-claim-guard.mjs', 'not json "Stop"');
	check(r.code, 0, 'unreadable payload: fail open');
	const card = {
		hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', session_id: `SID-SC-CARD-${process.pid}-${Date.now()}`, transcript_path: sc('', ''),
		tool_input: { questions: [{ question: 'Все комнаты сейчас на Э1, ни одна не сдана. Так?', header: 'Rooms', multiSelect: false, options: [{ label: 'Yes', description: 'x' }, { label: 'No', description: 'y' }] }] },
	};
	r = runHook('state-claim-guard.mjs', card);
	check(r.code, 2, 'a card with an unchecked premise is sent back');
	r = runHook('state-claim-guard.mjs', card);
	check(r.code, 0, 'the same card asked again passes');
	// ---- editor-guard: parser ------------------------------------------------------------------------------------
	console.log('\n--- editor-guard: parser ---');
	const cls = (c) => classify(c);
	check(cls('taskkill /F /IM UnrealEditor.exe').killByImage, true, 'taskkill /im is a kill by image');
	check(cls('Stop-Process -Name UnrealEditor -Force').killByImage, true, 'Stop-Process -Name');
	check(cls('Get-Process UnrealEditor | ForEach-Object { $_.CloseMainWindow() }').killByImage, true, 'CloseMainWindow over every editor');
	check(cls('Get-Process UnrealEditor | Select Id, StartTime').killByImage, false, 'listing editors is not a kill');
	check(cls('$p = Get-Process UnrealEditor; $p.Kill()').killByImage, true, 'a variable holding every editor, then Kill()');
	check(cls('Get-CimInstance Win32_Process -Filter "Name=\'UnrealEditor.exe\'" | Invoke-CimMethod -MethodName Terminate').killByImage, true, 'CIM Terminate over every editor');
	check(cls('echo "taskkill /IM UnrealEditor.exe"').killByImage, false, 'a quoted mention is not a kill');
	check(cls('sed -i s/a/b/ ue-editor-kill-restore-dialog.md  # the UnrealEditor note').killByImage, false, 'a file name with "kill" next to the editor name is not a kill');
	check(cls("python - <<'EOF'\ndoc = '''\ntaskkill /IM UnrealEditor.exe\n'''\nEOF\necho done").killByImage, false, 'a heredoc body is data, not a command');
	check(cls("$t = @'\nStop-Process -Name UnrealEditor\n'@\nSet-Content a.md $t").killByImage, false, 'a here-string body is data');
	check(cls("cat <<'EOF' > a.txt\nx\nEOF\ntaskkill /IM UnrealEditor.exe").killByImage, true, 'a kill after a heredoc still counts');
	check(cls('taskkill /PID 1234 /F').killPids, [1234], 'taskkill /pid');
	check(cls('Stop-Process -Id 1234,5678').killPids, [1234, 5678], 'Stop-Process -Id list');
	check(cls('(Get-Process -Id 4321).CloseMainWindow()').killPids, [4321], 'CloseMainWindow by pid');
	check(cls('kill 999').killPids, [999], 'bash kill');
	check(cls('kill -KILL 501').killPids, [501], 'bash kill with a named signal');
	check(cls('wmic process where processid=501 delete').killPids, [501], 'wmic delete by pid');
	check(cls('Get-CimInstance Win32_Process -Filter "ProcessId=501" | Remove-CimInstance').killPids, [501], 'CIM remove by pid');
	check(cls('cmd /c taskkill /f /im UnrealEditor.exe').killByImage, true, 'taskkill behind cmd /c');
	check(cls('cmd //c "taskkill //f //im UnrealEditor.exe"').killByImage, true, 'taskkill behind cmd //c in quotes');
	check(cls('powershell -NoProfile -Command "Stop-Process -Name UnrealEditor"').killByImage, true, 'Stop-Process behind powershell -Command');
	check(cls('timeout 30 taskkill /f /im UnrealEditor.exe').killByImage, true, 'taskkill behind a timeout prefix');
	check(cls('if ($x) { Stop-Process -Name UnrealEditor }').killByImage, true, 'a kill inside a PowerShell block');
	check(cls('taskkill /f /im Unreal*').killByImage, true, 'a wildcard that takes the editor in');
	check(cls('Get-Process *Unreal* | Stop-Process -Force').killByImage, true, 'Get-Process by wildcard into Stop-Process');
	check(cls('Stop-Process -ProcessName UnrealEditor -Force').killByImage, true, 'Stop-Process -ProcessName');
	check(cls('$p = Get-Process UnrealEditor; Stop-Process -Id $p.Id -Force').killByImage, true, 'every editor into a variable, then a kill by that variable');
	check(cls('taskkill /pid 99999 /f; taskkill /f /im UnrealEditor.exe').killByImage, true, 'a pid kill does not hide a kill by image');
	check(cls('Get-Process UnrealEditor | Select Id; Stop-Process -Id 77').killByImage, false, 'listing editors and stopping a literal pid is not a kill by image');
	check(cls('ls C:/projects/unreal/Game; taskkill /pid 77 /f').killByImage, false, 'a path with "unreal" in it is not the image');
	check(!!cls(String.raw`& "C:\Program Files\Epic Games\UE_5.8\Engine\Binaries\Win64\UnrealEditor.exe" "C:\p\G\G.uproject"`).launch, true, 'a quoted editor path with spaces is a launch');
	check(cls(String.raw`Start-Process "C:\UE\UnrealEditor.exe" -ArgumentList '"C:\p\X.uproject"'`).launch?.uproject, String.raw`C:\p\X.uproject`, 'Start-Process launch names its project');
	check(cls('grep -n UnrealEditor.exe Saved/Logs/G.log').launch, null, 'a grep for the editor name is not a launch');
	check(cls(String.raw`"C:\UE\Build.bat" GEditor Win64 Development -Project=x`).build, { editorTarget: true }, 'an editor target build');
	check(cls(String.raw`"C:\UE\Build.bat" G Win64 Shipping`).build, { editorTarget: false }, 'a game target build');
	check(cls('cmd /c Utils\\increment-compile.cmd').build, { editorTarget: true }, 'a project compile script counts as an editor build');
	check(cls('git status').build, null, 'git status is nothing');

	// ---- editor-guard: end to end over a synthetic process table -------------------------------------------------
	console.log('\n--- editor-guard: end to end ---');
	const gp = join(tmp, 'gproj'), other = join(tmp, 'other'), free = join(tmp, 'free');
	for (const [d, n] of [[gp, 'G'], [other, 'O'], [free, 'F']]) { mkdirSync(d, { recursive: true }); writeFileSync(join(d, `${n}.uproject`), '{}'); }
	writeFileSync(join(gp, '.mcp.json'), JSON.stringify({ mcpServers: { 'unreal-mcp': { type: 'http', url: 'http://127.0.0.1:18777/mcp' } } }));
	const ft = (ms) => (ms + 11644473600000) * 10000;
	const guardFixture = (listeners) => {
		const f = join(tmp, `procs-${Object.values(listeners).join('-') || 'none'}.json`);
		writeFileSync(f, JSON.stringify({
			processes: [
				{ p: 1, q: 0, n: 'explorer.exe', c: 'explorer', s: ft(1e12) },
				{ p: 77, q: 1, n: 'notepad.exe', c: 'notepad', s: ft(1e12 + 1) },
				{ p: 501, q: 1, n: 'UnrealEditor.exe', c: `"C:\\UE\\UnrealEditor.exe" "${join(gp, 'G.uproject')}"`, s: ft(1e12 + 2) },
				{ p: 502, q: 1, n: 'UnrealEditor.exe', c: `"C:\\UE\\UnrealEditor.exe" "${join(other, 'O.uproject')}"`, s: ft(1e12 + 3) },
			],
			listeners,
			memory: { ramGb: 16, commitGb: 24 },
		}));
		return { UE_OWNER_FIXTURE: f };
	};
	const env0 = guardFixture({});
	const pre = (command, cwd = gp, env = env0) => runHook('editor-guard.mjs', { hook_event_name: 'PreToolUse', tool_name: 'PowerShell', tool_use_id: 't1', cwd, tool_input: { command } }, env);
	check(pre('taskkill /F /IM UnrealEditor.exe').code, 2, 'kill by image -> blocked');
	check(pre('Stop-Process -Id 501').code, 2, 'stopping a person\'s editor by pid -> blocked');
	check(pre('Stop-Process -Id 77').code, 0, 'stopping a non-editor pid passes');
	check(pre(`& "C:\\UE\\UnrealEditor.exe" "${join(gp, 'G.uproject')}"`).code, 2, 'a second editor of the same project -> blocked');
	check(pre(`& "C:\\UE\\UnrealEditor.exe" "${join(free, 'F.uproject')}"`, free).code, 2, 'another project\'s person editor runs -> launch waits');
	check(pre(`& "C:\\UE\\UnrealEditor.exe" "${join(free, 'F.uproject')}" --alongside`, free).code, 0, '--alongside when the person allowed it');
	check(pre(`& "C:\\UE\\UnrealEditor-Cmd.exe" "${join(free, 'F.uproject')}" -RenderOffScreen`, free).code, 0, 'a headless editor next to another project\'s editor passes');
	check(pre(`& "C:\\UE\\UnrealEditor-Cmd.exe" "${join(gp, 'G.uproject')}" -RenderOffScreen`).code, 2, 'a headless second editor of the same project -> blocked');
	check(pre('"C:\\UE\\Build.bat" GEditor Win64 Development').code, 2, 'editor build while the project\'s editor runs -> blocked');
	check(pre('"C:\\UE\\Build.bat" FEditor Win64 Development', free).code, 0, 'editor build of a project without an editor passes');
	check(pre('git status').code, 0, 'an unrelated command passes');
	rmSync(join(tmp, 'guard-state', 'port-18777.json'), { force: true });
	const mcp = (env) => runHook('editor-guard.mjs', { hook_event_name: 'PreToolUse', tool_name: 'mcp__unreal-mcp__call_tool', cwd: gp, tool_input: {} }, env);
	check(mcp(guardFixture({ 18777: 502 })).code, 2, 'MCP port answered by another project\'s editor -> blocked');
	rmSync(join(tmp, 'guard-state', 'port-18777.json'), { force: true });
	check(mcp(guardFixture({ 18777: 501 })).code, 0, 'MCP port answered by this project\'s editor passes');
	rmSync(join(tmp, 'guard-state', 'port-18777.json'), { force: true });
	const toolset = runHook('editor-guard.mjs', { hook_event_name: 'PreToolUse', tool_name: 'mcp__unreal-mcp__call_tool', cwd: gp, tool_input: {} }, guardFixture({ 18777: 501 }));
	check([toolset.code, /"permissionDecision"/.test(toolset.stdout)], [0, false], 'a toolset call into a person\'s editor of this project is not asked about');
	rmSync(join(tmp, 'guard-state', 'port-18777.json'), { force: true });
	r = runHook('editor-guard.mjs', { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'never-seen', cwd: gp, tool_input: { command: 'ls' } }, env0);
	check([r.code, r.stdout], [0, ''], 'PostToolUse without a PreToolUse record is silent');

	// Adoption: which editors that appeared during a call become this session's.
	const adoptFixture = () => {
		const f = join(tmp, 'procs-adopt.json');
		const born = ft(Date.now() + 1500);
		writeFileSync(f, JSON.stringify({
			processes: [
				{ p: 900, q: 1, n: 'claude.exe', c: 'claude', s: ft(1e12) },
				{ p: 601, q: 9991, n: 'UnrealEditor.exe', c: `"C:\\UE\\UnrealEditor.exe" "${join(gp, 'G.uproject')}"`, s: born },
				{ p: 602, q: 9992, n: 'UnrealEditor-Cmd.exe', c: `"C:\\UE\\UnrealEditor-Cmd.exe" "${join(gp, 'G.uproject')}"`, s: born },
				{ p: 603, q: 9993, n: 'UnrealEditor-Cmd.exe', c: `"C:\\UE\\UnrealEditor-Cmd.exe" "${join(other, 'O.uproject')}"`, s: born },
			],
			listeners: {},
		}));
		return { UE_OWNER_FIXTURE: f, CLAUDE_PID: '900' };
	};
	const marker = (proj, pid) => existsSync(join(proj, 'Saved', 'AgentEditors', `${pid}.json`));
	const call = (id, command) => {
		const env = adoptFixture();
		const p = { tool_name: 'Bash', tool_use_id: id, cwd: gp, tool_input: { command } };
		runHook('editor-guard.mjs', { hook_event_name: 'PreToolUse', ...p }, env);
		return runHook('editor-guard.mjs', { hook_event_name: 'PostToolUse', ...p }, env);
	};
	call('adopt-1', 'echo hello');
	check([marker(gp, 601), marker(gp, 602), marker(other, 603)], [false, true, false],
		'an unrelated command adopts only a headless editor of its own project - never a window, never another project');
	call('adopt-2', `node launch.mjs "${join(gp, 'G.uproject')}"`);
	check(marker(gp, 601), true, 'a command that names the project may have started the window too');

	// ---- install-editor-guard ------------------------------------------------------------------------------------
	console.log('\n--- install-editor-guard ---');
	const base = { model: 'x', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node other.mjs' }] }] } };
	const once = wire(base, { hookPath: 'C:/k/hooks/editor-guard.mjs' });
	check(once.changes.length, 2, 'install adds Pre and Post');
	check(once.settings.hooks.PreToolUse.length, 2, 'the foreign hook stays');
	check(wire(once.settings, { hookPath: 'C:/k/hooks/editor-guard.mjs' }).changes.length, 0, 'a second install changes nothing');
	const old = structuredClone(once.settings);
	old.hooks.PostToolUse[0].matcher = 'Bash|PowerShell';
	check(wire(old, { hookPath: 'C:/k/hooks/editor-guard.mjs' }).changes, ['PostToolUse: matcher Bash|PowerShell -> Bash|PowerShell|mcp__.*unreal.*'], 'an older wiring gets the new matcher');
	const gone = wire(once.settings, { uninstall: true });
	check([gone.settings.hooks.PreToolUse.length, gone.settings.hooks.PostToolUse], [1, undefined], 'uninstall removes only the guard');

	// ---- session-state ---------------------------------------------------------------------------------------------
	console.log('\n--- session-state ---');
	const sp = join(tmp, 'StateGame');
	const touch = (rel, ms) => {
		mkdirSync(dirname(join(sp, rel)), { recursive: true });
		writeFileSync(join(sp, rel), '');
		if (ms) utimesSync(join(sp, rel), ms / 1000, ms / 1000);
	};
	const t0 = Date.now() - 3600_000;
	touch('StateGame.uproject');
	touch('Source/Built/A.cpp', t0);
	touch('Binaries/Win64/UnrealEditor-Built.dll', t0 + 60_000);
	touch('Source/Stale/B.cpp', t0 + 120_000);
	touch('Binaries/Win64/UnrealEditor-Stale.dll', t0);
	touch('Plugins/Kit/Kit.uplugin');
	touch('Plugins/Kit/Source/KitRuntime/C.h', t0);
	check(staleModules(sp).map((s) => [s.module, s.built > 0]).sort(), [['KitRuntime', false], ['Stale', true]], 'stale and never-built modules found, the built one not');
	const dp = join(tmp, 'DescGame');
	const putDesc = (rel, body, ms) => {
		mkdirSync(dirname(join(dp, rel)), { recursive: true });
		writeFileSync(join(dp, rel), body ?? '');
		if (ms) utimesSync(join(dp, rel), ms / 1000, ms / 1000);
	};
	putDesc('DescGame.uproject', JSON.stringify({ Modules: [{ Name: 'Game', Type: 'Runtime' }], Plugins: [{ Name: 'Off', Enabled: false }] }));
	putDesc('Source/Game/A.cpp', '', t0);
	putDesc('Source/Undeclared/B.cpp', '', t0);
	putDesc('Plugins/Audio/Audio.uplugin', '﻿' + JSON.stringify({ Modules: [
		{ Name: 'AudioCore', Type: 'Runtime' },
		{ Name: 'AudioMac', Type: 'Runtime', PlatformAllowList: ['Mac'] },
		{ Name: 'AudioTool', Type: 'Program' },
	] }));
	for (const m of ['AudioCore', 'AudioMac', 'AudioTool', 'AudioLink']) putDesc(`Plugins/Audio/Source/${m}/X.cpp`, '', t0);
	putDesc('Plugins/Off/Off.uplugin', JSON.stringify({ Modules: [{ Name: 'OffRuntime', Type: 'Runtime' }] }));
	putDesc('Plugins/Off/Source/OffRuntime/Y.cpp', '', t0);
	putDesc('Plugins/Opt/Opt.uplugin', JSON.stringify({ EnabledByDefault: false, Modules: [{ Name: 'OptRuntime', Type: 'Runtime' }] }));
	putDesc('Plugins/Opt/Source/OptRuntime/Z.cpp', '', t0);
	check(staleModules(dp).map((s) => s.module).sort(), ['AudioCore', 'Game'], 'only modules the descriptors build: undeclared, other-platform, Program and disabled plugins skipped');
	const noProcs = join(tmp, 'no-procs.json');
	writeFileSync(noProcs, JSON.stringify({ processes: [] }));
	r = runHook('session-state.mjs', { hook_event_name: 'SessionStart', cwd: sp }, { UE_OWNER_FIXTURE: noProcs, CLAUDE_PROJECT_DIR: '' });
	const stateCtx = JSON.parse(r.stdout || '{}').hookSpecificOutput?.additionalContext ?? '';
	check([/none of this project running/.test(stateCtx), /Stale is stale/.test(stateCtx), /KitRuntime is stale \(never built/.test(stateCtx)], [true, true, true], 'context: editor, stale and never-built modules');
	r = runHook('session-state.mjs', { hook_event_name: 'SessionStart', cwd: tmp }, { CLAUDE_PROJECT_DIR: '' });
	check([r.code, r.stdout], [0, ''], 'silent outside an Unreal project');
	r = runHook('session-state.mjs', { hook_event_name: 'SessionStart', cwd: sp }, { UE_WS_SESSION_STATE: '0' });
	check(r.stdout, '', 'UE_WS_SESSION_STATE=0 turns it off');

	// ---- skill-lint ------------------------------------------------------------------------------------------------
	console.log('\n--- skill-lint ---');
	const lp = join(tmp, 'LintGame');
	const put = (rel, text) => {
		mkdirSync(dirname(join(lp, rel)), { recursive: true });
		writeFileSync(join(lp, rel), text);
	};
	put('.claude/skill-lint.json', JSON.stringify({
		skillsDir: '.agents/skills', instructions: '.agents/AGENTS.md', listSection: 'Skills Usage', countPattern: 'all (\\d+) skills',
		pathRoots: ['Utils', 'Docs'], skillNamePattern: 'zz-[a-z0-9-]+', notSkills: ['zz-build'], optionalPaths: ['Docs/later'],
		retired: { 'old-tool.cmd': 'removed' },
	}));
	put('Utils/real.py', '');
	put('Docs/real.md', '');
	put('.agents/skills/zz-good/SKILL.md', '---\nname: zz-good\ndescription: fine\n---\nRun `Utils/real.py`, see Docs/real.md, Docs/later/x.md and `zz-build`.\n');
	put('.agents/skills/zz-bad/SKILL.md', '---\nname: zz-wrong\ndescription: x\n---\nRun Utils/gone.py and ghost.cmd, old-tool.cmd, skill `zz-missing`, mcp__nosrv__do.\n');
	put('.agents/AGENTS.md', '# A\n\n## Skills Usage\n- **zz-good**: x\n- **zz-gone**: y\n\nCovers all 3 skills.\n\n## Next\n');
	const lint = lintProject(lp).problems.map((p) => p.slice(1, 4)).sort();
	check(lint, ['FRM', 'LST', 'LST', 'LST', 'MCP', 'PTH', 'RET', 'SCR', 'SCR', 'SKL'], 'every kind of broken reference is reported, the good skill is clean');
	r = runHook('skill-lint-after-edit.mjs', { tool_input: { file_path: join(lp, '.agents/skills/zz-good/SKILL.md') } });
	check([r.code, /\[PTH\].*gone\.py/.test(r.stderr)], [2, true], 'an edit of a skill runs the linter and returns its problems');
	r = runHook('skill-lint-after-edit.mjs', { tool_input: { file_path: join(lp, 'Docs/real.md') } });
	check(r.code, 0, 'an edit outside the skills and the instructions is not linted');
	r = runHook('skill-lint-after-edit.mjs', { tool_input: { file_path: join(tmp, 'StateGame', 'notes.md') } });
	check(r.code, 0, 'silent in a project without .claude/skill-lint.json');
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(fails.length ? `\nhooks-test: ${pass} passed, ${fails.length} FAILED` : `\nhooks-test: ${pass} passed, 0 failed`);
process.exit(fails.length ? 1 : 0);
