import { realpath } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, type Component, type TUI, wrapTextWithAnsi } from "@earendil-works/pi-tui";

type WorktreeEntry = {
	path: string;
	head?: string;
	branchRef?: string;
	branch?: string;
	detached: boolean;
	bare: boolean;
	locked?: string;
	prunable?: string;
};

type DefaultBranch = {
	name: string;
	source: string;
};

type DirtyStatus = {
	dirty: boolean;
	changeCount: number;
	error?: string;
};

type WorktreeCandidate = WorktreeEntry & {
	id: string;
	displayName: string;
	dirty: boolean;
	changeCount: number;
	statusError?: string;
	isDefaultBranch: boolean;
	isCurrent: boolean;
	reasons: string[];
	selectable: boolean;
	selected: boolean;
};

type PruneResult = {
	removed: WorktreeCandidate[];
	skipped: Array<{ candidate: WorktreeCandidate; reason: string }>;
	failed: Array<{ candidate: WorktreeCandidate; error: string }>;
};

const COMMAND_NAME = "prune-worktrees";
const STATUS_TIMEOUT_MS = 10_000;
const GIT_TIMEOUT_MS = 10_000;
const REMOVE_TIMEOUT_MS = 120_000;

function trim(value: string) {
	return value.trim().replace(/\r?\n$/, "");
}

function firstLine(value: string) {
	return trim(value).split(/\r?\n/)[0] ?? "";
}

function shortBranchName(ref: string) {
	return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
}

function stripRemotePrefix(value: string, remote: string) {
	const prefix = `${remote}/`;
	return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

function shortHead(head?: string) {
	return head ? head.slice(0, 8) : "unknown";
}

async function canonicalPath(path: string) {
	try {
		return await realpath(path);
	} catch {
		return resolve(path);
	}
}

async function currentGitRoot(pi: ExtensionAPI, cwd: string) {
	const result = await pi.exec("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: GIT_TIMEOUT_MS });
	if (result.code !== 0) {
		throw new Error(`not inside a git worktree: ${firstLine(result.stderr || result.stdout)}`);
	}
	return trim(result.stdout);
}

function parseWorktreePorcelainZ(stdout: string): WorktreeEntry[] {
	const entries: WorktreeEntry[] = [];
	let current: WorktreeEntry | undefined;

	for (const token of stdout.split("\0")) {
		if (!token) {
			if (current) {
				entries.push(current);
				current = undefined;
			}
			continue;
		}

		const space = token.indexOf(" ");
		const key = space === -1 ? token : token.slice(0, space);
		const value = space === -1 ? "" : token.slice(space + 1);

		if (key === "worktree") {
			if (current) entries.push(current);
			current = { path: value, detached: false, bare: false };
			continue;
		}

		if (!current) continue;

		if (key === "HEAD") current.head = value;
		else if (key === "branch") {
			current.branchRef = value;
			current.branch = shortBranchName(value);
		} else if (key === "detached") current.detached = true;
		else if (key === "bare") current.bare = true;
		else if (key === "locked") current.locked = value || "locked";
		else if (key === "prunable") current.prunable = value || "prunable";
	}

	if (current) entries.push(current);
	return entries;
}

async function listWorktrees(pi: ExtensionAPI, gitRoot: string) {
	const result = await pi.exec("git", ["worktree", "list", "--porcelain", "-z"], { cwd: gitRoot, timeout: GIT_TIMEOUT_MS });
	if (result.code !== 0) {
		throw new Error(`git worktree list failed: ${firstLine(result.stderr || result.stdout)}`);
	}
	return parseWorktreePorcelainZ(result.stdout);
}

async function listRemotes(pi: ExtensionAPI, gitRoot: string): Promise<string[]> {
	const result = await pi.exec("git", ["remote"], { cwd: gitRoot, timeout: GIT_TIMEOUT_MS });
	if (result.code !== 0) return [];
	const remotes = result.stdout.split(/\r?\n/).map((line: string) => line.trim()).filter(Boolean);
	return remotes.includes("origin") ? ["origin", ...remotes.filter((remote: string) => remote !== "origin")] : remotes;
}

async function detectRemoteDefaultBranch(pi: ExtensionAPI, gitRoot: string, remote: string): Promise<DefaultBranch | undefined> {
	const result = await pi.exec("git", ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`], {
		cwd: gitRoot,
		timeout: GIT_TIMEOUT_MS,
	});
	if (result.code !== 0) return undefined;

	const ref = trim(result.stdout);
	if (!ref) return undefined;
	return { name: stripRemotePrefix(ref, remote), source: `${remote}/HEAD` };
}

async function listRemoteBranches(pi: ExtensionAPI, gitRoot: string, remote: string): Promise<string[]> {
	const result = await pi.exec("git", ["for-each-ref", "--format=%(refname:short)", `refs/remotes/${remote}`], {
		cwd: gitRoot,
		timeout: GIT_TIMEOUT_MS,
	});
	if (result.code !== 0) return [];
	return result.stdout
		.split(/\r?\n/)
		.map((line: string) => line.trim())
		.filter((line: string) => line && line !== `${remote}/HEAD`)
		.map((line: string) => stripRemotePrefix(line, remote));
}

async function detectDefaultBranch(pi: ExtensionAPI, gitRoot: string): Promise<DefaultBranch | undefined> {
	const remotes = await listRemotes(pi, gitRoot);
	for (const remote of remotes) {
		const detected = await detectRemoteDefaultBranch(pi, gitRoot, remote);
		if (detected) return detected;
	}

	for (const remote of remotes) {
		const branches = await listRemoteBranches(pi, gitRoot, remote);
		const uniqueBranches = [...new Set(branches)];
		if (uniqueBranches.length === 1) {
			return { name: uniqueBranches[0]!, source: `only branch on ${remote}` };
		}
	}

	return undefined;
}

async function listLocalBranches(pi: ExtensionAPI, gitRoot: string): Promise<string[]> {
	const result = await pi.exec("git", ["for-each-ref", "--format=%(refname:short)", "refs/heads"], {
		cwd: gitRoot,
		timeout: GIT_TIMEOUT_MS,
	});
	if (result.code !== 0) return [];
	return result.stdout.split(/\r?\n/).map((line: string) => line.trim()).filter(Boolean).sort();
}

async function resolveDefaultBranch(pi: ExtensionAPI, gitRoot: string, ctx: ExtensionContext): Promise<DefaultBranch> {
	const detected = await detectDefaultBranch(pi, gitRoot);
	if (detected) return detected;

	const localBranches = await listLocalBranches(pi, gitRoot);
	if (localBranches.length === 1) {
		return { name: localBranches[0]!, source: "only local branch" };
	}

	const choice = await ctx.ui.select("Default branch not detected. Pick branch to protect:", [...localBranches, "Cancel"]);
	if (!choice || choice === "Cancel") throw new Error("Cancelled: default branch not selected");
	return { name: choice, source: "selected by user" };
}

async function dirtyStatus(pi: ExtensionAPI, worktreePath: string): Promise<DirtyStatus> {
	const result = await pi.exec("git", ["status", "--porcelain", "--untracked-files=normal"], {
		cwd: worktreePath,
		timeout: STATUS_TIMEOUT_MS,
	});
	if (result.code !== 0) {
		return { dirty: false, changeCount: 0, error: firstLine(result.stderr || result.stdout) || "git status failed" };
	}

	const changes = result.stdout.split(/\r?\n/).filter(Boolean);
	return { dirty: changes.length > 0, changeCount: changes.length };
}

function displayName(entry: WorktreeEntry) {
	if (entry.branch) return entry.branch;
	if (entry.detached) return `detached:${shortHead(entry.head)}`;
	return basename(entry.path) || entry.path;
}

function reasonSuffix(reasons: string[]) {
	return reasons.length > 0 ? ` - ${reasons.join(", ")}` : "";
}

async function buildCandidates(pi: ExtensionAPI, gitRoot: string, currentRoot: string, defaultBranch: DefaultBranch) {
	const entries = await listWorktrees(pi, gitRoot);
	const currentCanonical = await canonicalPath(currentRoot);
	const candidates: WorktreeCandidate[] = [];

	for (const entry of entries) {
		const pathCanonical = await canonicalPath(entry.path);
		const status = await dirtyStatus(pi, entry.path);
		const isDefaultBranch = entry.branch === defaultBranch.name;
		const isCurrent = pathCanonical === currentCanonical;
		const reasons: string[] = [];

		if (status.dirty) reasons.push("dirty");
		if (isDefaultBranch) reasons.push("default branch");
		if (isCurrent) reasons.push("current");
		if (entry.locked) reasons.push("locked");
		if (entry.bare) reasons.push("bare");
		if (entry.prunable) reasons.push("prunable");
		if (status.error) reasons.push("status error");

		const selectable = !isDefaultBranch && !isCurrent && !entry.locked && !entry.bare && !entry.prunable && !status.error;
		candidates.push({
			...entry,
			id: entry.path,
			displayName: displayName(entry),
			dirty: status.dirty,
			changeCount: status.changeCount,
			statusError: status.error,
			isDefaultBranch,
			isCurrent,
			reasons,
			selectable,
			selected: selectable && !status.dirty && entry.branch !== "main",
		});
	}

	return candidates.sort((a, b) => a.displayName.localeCompare(b.displayName));
}

function selectedCount(candidates: WorktreeCandidate[]) {
	return candidates.filter((candidate) => candidate.selected).length;
}

function selectableCount(candidates: WorktreeCandidate[]) {
	return candidates.filter((candidate) => candidate.selectable).length;
}

function toggleCandidate(candidate: WorktreeCandidate) {
	if (!candidate.selectable) return;
	candidate.selected = !candidate.selected;
}

async function showPruneSelector(ctx: ExtensionContext, candidates: WorktreeCandidate[], defaultBranch: DefaultBranch) {
	return ctx.ui.custom<string[] | null>((
		tui: TUI,
		theme: Theme,
		_keybindings: KeybindingsManager,
		done: (result: string[] | null) => void,
	): Component => {
		let index = candidates.findIndex((candidate) => candidate.selectable);
		if (index < 0) index = 0;
		let cachedWidth: number | undefined;
		let cachedLines: string[] | undefined;

		function invalidate() {
			cachedWidth = undefined;
			cachedLines = undefined;
		}

		function refresh() {
			invalidate();
			tui.requestRender();
		}

		function submit() {
			done(candidates.filter((candidate) => candidate.selected).map((candidate) => candidate.id));
		}

		function renderCandidate(candidate: WorktreeCandidate, selectedRow: boolean, width: number) {
			const cursor = selectedRow ? theme.fg("accent", ">") : " ";
			const checkbox = candidate.selected ? "[x]" : "[ ]";
			const suffix = reasonSuffix(candidate.reasons);
			const text = `${cursor} ${checkbox} ${candidate.displayName}${suffix}`;
			if (!candidate.selectable) return truncateToWidth(theme.fg(selectedRow ? "accent" : "muted", text), width);
			if (selectedRow) return truncateToWidth(theme.fg("accent", text), width);
			return truncateToWidth(text, width);
		}

		function render(width: number) {
			if (cachedLines && cachedWidth === width) return cachedLines;

			const renderWidth = Math.max(1, width);
			const lines: string[] = [];
			const maxVisible = Math.min(Math.max(5, renderWidth < 80 ? 8 : 12), Math.max(1, candidates.length));
			const start = Math.max(0, Math.min(index - Math.floor(maxVisible / 2), candidates.length - maxVisible));
			const end = Math.min(candidates.length, start + maxVisible);

			lines.push(theme.fg("accent", "─".repeat(renderWidth)));
			lines.push(truncateToWidth(theme.fg("accent", theme.bold("Prune Worktrees")), renderWidth));
			lines.push(
				truncateToWidth(
					theme.fg(
						"muted",
						`default branch: ${defaultBranch.name} (${defaultBranch.source}) · selected ${selectedCount(candidates)}/${selectableCount(candidates)}`,
					),
					renderWidth,
				),
			);
			lines.push("");

			for (let i = start; i < end; i++) {
				const candidate = candidates[i]!;
				const selectedRow = i === index;
				lines.push(renderCandidate(candidate, selectedRow, renderWidth));
				if (selectedRow) {
					lines.push(truncateToWidth(theme.fg("dim", `    ${candidate.path}`), renderWidth));
					if (candidate.changeCount > 0) {
						lines.push(truncateToWidth(theme.fg("warning", `    ${candidate.changeCount} change(s)`), renderWidth));
					}
					if (candidate.statusError) {
						for (const line of wrapTextWithAnsi(theme.fg("warning", `    ${candidate.statusError}`), renderWidth)) {
							lines.push(line);
						}
					}
				}
			}

			if (start > 0 || end < candidates.length) {
				lines.push(truncateToWidth(theme.fg("dim", `  (${index + 1}/${candidates.length})`), renderWidth));
			}

			lines.push("");
			lines.push(
				truncateToWidth(
					theme.fg("dim", "↑↓ move • space toggle • a all • n none • enter prune selected • esc cancel"),
					renderWidth,
				),
			);
			lines.push(theme.fg("accent", "─".repeat(renderWidth)));

			cachedWidth = width;
			cachedLines = lines;
			return lines;
		}

		function handleInput(data: string) {
			if (matchesKey(data, Key.up)) {
				index = index <= 0 ? candidates.length - 1 : index - 1;
				refresh();
				return;
			}
			if (matchesKey(data, Key.down)) {
				index = index >= candidates.length - 1 ? 0 : index + 1;
				refresh();
				return;
			}
			if (matchesKey(data, Key.space) || data === " ") {
				toggleCandidate(candidates[index]!);
				refresh();
				return;
			}
			if (data === "a") {
				for (const candidate of candidates) if (candidate.selectable) candidate.selected = true;
				refresh();
				return;
			}
			if (data === "n") {
				for (const candidate of candidates) candidate.selected = false;
				refresh();
				return;
			}
			if (matchesKey(data, Key.enter)) {
				submit();
				return;
			}
			if (matchesKey(data, Key.escape)) {
				done(null);
			}
		}

		return { render, invalidate, handleInput };
	});
}

function formatWorktreeList(candidates: WorktreeCandidate[], limit = 12) {
	const lines = candidates.slice(0, limit).map((candidate) => `- ${candidate.displayName}: ${candidate.path}`);
	if (candidates.length > limit) lines.push(`- …${candidates.length - limit} more`);
	return lines.join("\n");
}

async function pruneSelected(
	pi: ExtensionAPI,
	gitRoot: string,
	currentRoot: string,
	defaultBranch: DefaultBranch,
	selected: WorktreeCandidate[],
): Promise<PruneResult> {
	const result: PruneResult = { removed: [], skipped: [], failed: [] };
	const currentCanonical = await canonicalPath(currentRoot);

	for (const candidate of selected) {
		const candidateCanonical = await canonicalPath(candidate.path);
		if (candidateCanonical === currentCanonical) {
			result.skipped.push({ candidate, reason: "current" });
			continue;
		}
		if (candidate.branch === defaultBranch.name) {
			result.skipped.push({ candidate, reason: "default branch" });
			continue;
		}
		if (candidate.locked) {
			result.skipped.push({ candidate, reason: "locked" });
			continue;
		}
		if (candidate.bare) {
			result.skipped.push({ candidate, reason: "bare" });
			continue;
		}
		if (candidate.prunable) {
			result.skipped.push({ candidate, reason: "prunable" });
			continue;
		}

		const status = await dirtyStatus(pi, candidate.path);
		if (status.error) {
			result.skipped.push({ candidate, reason: `status error: ${status.error}` });
			continue;
		}
		const remove = await pi.exec("git", ["worktree", "remove", "--force", candidate.path], {
			cwd: gitRoot,
			timeout: REMOVE_TIMEOUT_MS,
		});
		if (remove.code === 0) {
			result.removed.push(candidate);
		} else {
			result.failed.push({ candidate, error: firstLine(remove.stderr || remove.stdout) || "git worktree remove failed" });
		}
	}

	if (result.removed.length > 0) {
		await pi.exec("git", ["worktree", "prune"], { cwd: gitRoot, timeout: GIT_TIMEOUT_MS });
	}

	return result;
}

function summarizePrune(result: PruneResult) {
	const parts = [`removed ${result.removed.length}`];
	if (result.skipped.length) parts.push(`skipped ${result.skipped.length}`);
	if (result.failed.length) parts.push(`failed ${result.failed.length}`);
	return parts.join(", ");
}

function detailedPruneSummary(result: PruneResult) {
	const lines = [summarizePrune(result)];
	for (const candidate of result.removed) lines.push(`removed ${candidate.displayName}`);
	for (const skipped of result.skipped) lines.push(`skipped ${skipped.candidate.displayName}: ${skipped.reason}`);
	for (const failed of result.failed) lines.push(`failed ${failed.candidate.displayName}: ${failed.error}`);
	return lines.join("\n");
}

export default function pruneWorktreesExtension(pi: ExtensionAPI) {
	pi.registerCommand(COMMAND_NAME, {
		description: "Interactively prune non-default git worktrees, including dirty ones",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify(`/${COMMAND_NAME} requires TUI mode`, "error");
				return;
			}

			try {
				const gitRoot = await currentGitRoot(pi, ctx.cwd);
				const currentRoot = await currentGitRoot(pi, ctx.cwd);
				const defaultBranch = await resolveDefaultBranch(pi, gitRoot, ctx);
				const candidates = await buildCandidates(pi, gitRoot, currentRoot, defaultBranch);

				if (candidates.length === 0) {
					ctx.ui.notify("No git worktrees found", "info");
					return;
				}

				const selectedIds = await showPruneSelector(ctx, candidates, defaultBranch);
				if (selectedIds === null) {
					ctx.ui.notify("Cancelled", "info");
					return;
				}

				const selected = candidates.filter((candidate) => selectedIds.includes(candidate.id));
				if (selected.length === 0) {
					ctx.ui.notify("No worktrees selected", "info");
					return;
				}

				const confirmed = await ctx.ui.confirm(`Prune ${selected.length} worktree(s)?`, formatWorktreeList(selected));
				if (!confirmed) {
					ctx.ui.notify("Cancelled", "info");
					return;
				}

				const pruneResult = await pruneSelected(pi, gitRoot, currentRoot, defaultBranch, selected);
				const level = pruneResult.failed.length > 0 ? "error" : pruneResult.skipped.length > 0 ? "warning" : "info";
				ctx.ui.notify(detailedPruneSummary(pruneResult), level);
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
