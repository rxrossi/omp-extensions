import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

const SESSION_VERSION = 3;

type ExportFormat = "html" | "jsonl";

type JsonRecord = Record<string, unknown>;

type TaskCallInfo = {
	ordinal: number;
	selectedEntryIndex: number;
	toolCallId: string;
	args: JsonRecord;
	assistantEntryId: string;
	assistantEntryTimestamp?: string;
};

type TaskAgentCandidate = {
	sourceLogPath: string;
	toolCallId: string;
	taskCallOrdinal: number;
	parentSessionFile: string;
	parentAgentId?: string;
	parentAssistantEntryId: string;
	parentAssistantEntryTimestamp?: string;
	parentAssistantEntryIndex: number;
	parentToolResultEntryId?: string;
	parentToolResultEntryTimestamp?: string;
	agentId: string;
	agent?: string;
	agentSource?: string;
	description?: string;
	task?: string;
	status?: string;
	outputPath?: string;
};

type ExportedTaskAgent = TaskAgentCandidate & {
	index: number;
	file: string;
};

type SkippedTaskAgent = {
	reason: string;
	toolCallId?: string;
	taskCallOrdinal?: number;
	parentSessionFile?: string;
	parentAgentId?: string;
	parentAssistantEntryId?: string;
	parentToolResultEntryId?: string;
	agentId?: string;
	agent?: string;
	description?: string;
	task?: string;
	logPath?: string;
};

type ParsedSessionFile = {
	prelude: JsonRecord[];
	header: JsonRecord;
	entries: JsonRecord[];
};

type ExportManifest = {
	version: number;
	exportedAt: string;
	format: ExportFormat;
	folder: string;
	main: {
		file: string;
		sourceSessionFile: string;
		sessionId?: string;
		cwd: string;
	};
	subagents: ExportedTaskAgent[];
	skipped: SkippedTaskAgent[];
};

type SessionManagerForBranchExport = {
	getHeader?: () => unknown;
	getSessionId?: () => unknown;
	getCwd?: () => unknown;
	getBranch: () => readonly unknown[];
};

function isRecord(value: unknown): value is JsonRecord {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function recordField(record: JsonRecord, key: string): JsonRecord | undefined {
	const value = record[key];
	return isRecord(value) ? value : undefined;
}

function stringField(record: JsonRecord, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" ? value : undefined;
}

function numberField(record: JsonRecord, key: string): number | undefined {
	const value = record[key];
	return typeof value === "number" ? value : undefined;
}


function recordArrayField(record: JsonRecord, key: string): JsonRecord[] {
	const value = record[key];
	if (!Array.isArray(value)) return [];

	const records: JsonRecord[] = [];
	for (const item of value) {
		if (isRecord(item)) records.push(item);
	}
	return records;
}

function report(ctx: ExtensionCommandContext, message: string, level: "info" | "warning" | "error" = "info") {
	if (ctx.hasUI) ctx.ui.notify(message, level);
	else if (level === "error") console.error(message);
	else console.log(message);
}

function stamp() {
	return new Date().toISOString().replace(/[:.]/g, "-");
}

function parseFirstPathArg(args: string) {
	const trimmed = args.trim();
	if (!trimmed) return undefined;
	const first = trimmed[0];
	if (first === '"' || first === "'") {
		const end = trimmed.indexOf(first, 1);
		return end >= 0 ? trimmed.slice(1, end) : trimmed.slice(1);
	}
	const space = trimmed.search(/\s/);
	return space >= 0 ? trimmed.slice(0, space) : trimmed;
}

function stripExportExtension(filePath: string) {
	return filePath.replace(/\.(jsonl|html?)$/i, "");
}

function resolveExportTarget(args: string, cwd: string): { folder: string; format: ExportFormat } {
	const requested = parseFirstPathArg(args);
	if (!requested) {
		return { folder: resolve(cwd, `omp-export-all-${stamp()}`), format: "html" };
	}

	const absolute = isAbsolute(requested) ? requested : resolve(cwd, requested);
	const lower = requested.toLowerCase();
	if (lower.endsWith(".jsonl")) return { folder: stripExportExtension(absolute), format: "jsonl" };
	if (lower.endsWith(".html") || lower.endsWith(".htm")) return { folder: stripExportExtension(absolute), format: "html" };
	return { folder: absolute, format: "html" };
}


async function run(command: string, args: string[], cwd: string): Promise<void> {
	await new Promise<void>((resolveRun, reject) => {
		const child = spawn(command, args, { cwd, stdio: ["ignore", "ignore", "pipe"], shell: false });
		let stderr = "";
		child.stderr?.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) resolveRun();
			else reject(new Error(stderr.trim() || `${command} exited with code ${code ?? 1}`));
		});
	});
}

async function exportHtml(inputPath: string, outputPath: string, cwd: string) {
	await run("omp", ["--export", inputPath, outputPath], cwd);
}

async function exportCurrentBranchJsonl(sessionManager: SessionManagerForBranchExport, outputPath: string, cwd: string) {
	await mkdir(dirname(outputPath), { recursive: true });
	const existingHeader = sessionManager.getHeader?.();
	const sessionId = sessionManager.getSessionId?.();
	const sessionCwd = sessionManager.getCwd?.();
	const header = {
		type: "session",
		version: isRecord(existingHeader) ? numberField(existingHeader, "version") ?? SESSION_VERSION : SESSION_VERSION,
		id: typeof sessionId === "string" ? sessionId : undefined,
		timestamp: new Date().toISOString(),
		cwd: typeof sessionCwd === "string" ? sessionCwd : cwd,
	};

	const lines = [JSON.stringify(header)];
	let prevId: string | null = null;
	for (const entry of sessionManager.getBranch()) {
		if (!isRecord(entry)) continue;
		lines.push(JSON.stringify({ ...entry, parentId: prevId }));
		prevId = stringField(entry, "id") ?? prevId;
	}
	await writeFile(outputPath, `${lines.join("\n")}\n`, "utf8");
}

async function readSessionFile(sourcePath: string): Promise<ParsedSessionFile> {
	const text = await readFile(sourcePath, "utf8");
	const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
	if (lines.length === 0) throw new Error("Empty session file");

	const records: JsonRecord[] = [];
	for (const [index, line] of lines.entries()) {
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch {
			throw new Error(`Invalid session JSONL record at line ${index + 1}`);
		}
		if (!isRecord(value)) throw new Error(`Session JSONL record at line ${index + 1} is not an object`);
		records.push(value);
	}

	const headerIndex = records.findIndex((record) => stringField(record, "type") === "session");
	if (headerIndex < 0) throw new Error("Source is not an OMP session JSONL file");

	return {
		prelude: records.slice(0, headerIndex),
		header: records[headerIndex],
		entries: records.slice(headerIndex + 1),
	};
}

function selectSessionBranch(entries: readonly JsonRecord[]): JsonRecord[] {
	const byId = new Map<string, JsonRecord>();
	for (const entry of entries) {
		const id = stringField(entry, "id");
		if (id) byId.set(id, entry);
	}

	let current = entries.findLast((entry) => stringField(entry, "id") !== undefined);
	const branch: JsonRecord[] = [];
	const visited = new Set<string>();
	while (current) {
		const id = stringField(current, "id");
		if (!id || visited.has(id)) break;
		visited.add(id);
		branch.push(current);
		const parentId = stringField(current, "parentId");
		current = parentId ? byId.get(parentId) : undefined;
	}
	branch.reverse();
	return branch;
}

async function exportJsonlBranchFromFile(sourcePath: string, outputPath: string) {
	const session = await readSessionFile(sourcePath);
	const exportedHeader = {
		...session.header,
		version: numberField(session.header, "version") ?? SESSION_VERSION,
		timestamp: new Date().toISOString(),
	};
	const outputLines = [
		...session.prelude.map((record) => JSON.stringify(record)),
		JSON.stringify(exportedHeader),
	];
	let prevId: string | null = null;
	for (const entry of selectSessionBranch(session.entries)) {
		outputLines.push(JSON.stringify({ ...entry, parentId: prevId }));
		prevId = stringField(entry, "id") ?? prevId;
	}
	await writeFile(outputPath, `${outputLines.join("\n")}\n`, "utf8");
}

async function exportSessionFile(sourcePath: string, outputPath: string, format: ExportFormat, cwd: string) {
	await mkdir(dirname(outputPath), { recursive: true });
	if (format === "html") await exportHtml(sourcePath, outputPath, cwd);
	else await exportJsonlBranchFromFile(sourcePath, outputPath);
}

function safePart(value: unknown, fallback: string, max = 48) {
	const raw = typeof value === "string" && value.trim() ? value.trim() : fallback;
	const safe = raw
		.replace(/[^a-zA-Z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, max)
		.replace(/[-_.]+$/g, "");
	return safe || fallback;
}


function uniqueStem(base: string, used: Set<string>) {
	let stem = base.slice(0, 180).replace(/[-_.]+$/g, "") || "task-session";
	let candidate = stem;
	let suffix = 2;
	while (used.has(candidate)) {
		candidate = `${stem}-${suffix}`;
		suffix++;
	}
	used.add(candidate);
	return candidate;
}


function collectTaskCalls(entries: readonly unknown[]) {
	const calls = new Map<string, TaskCallInfo>();
	let ordinal = 0;
	entries.forEach((entry, index) => {
		if (!isRecord(entry) || stringField(entry, "type") !== "message") return;
		const message = recordField(entry, "message");
		if (!message || stringField(message, "role") !== "assistant") return;

		for (const block of recordArrayField(message, "content")) {
			if (stringField(block, "type") !== "toolCall" || stringField(block, "name") !== "task") continue;
			const toolCallId = stringField(block, "id");
			if (!toolCallId) continue;

			ordinal++;
			calls.set(toolCallId, {
				ordinal,
				selectedEntryIndex: index + 1,
				toolCallId,
				args: recordField(block, "arguments") ?? {},
				assistantEntryId: stringField(entry, "id") ?? "",
				assistantEntryTimestamp: stringField(entry, "timestamp"),
			});
		}
	});
	return calls;
}


function collectTaskExports(entries: readonly unknown[], parentSessionFile: string, parentAgentId?: string) {
	const calls = collectTaskCalls(entries);
	const candidates = new Map<string, TaskAgentCandidate>();
	const skipped: SkippedTaskAgent[] = [];

	for (const entry of entries) {
		if (!isRecord(entry) || stringField(entry, "type") !== "message") continue;
		const message = recordField(entry, "message");
		if (!message || stringField(message, "role") !== "toolResult" || stringField(message, "toolName") !== "task") continue;

		const toolCallId = stringField(message, "toolCallId");
		const call = toolCallId ? calls.get(toolCallId) : undefined;
		const resultEntry = {
			parentToolResultEntryId: stringField(entry, "id"),
			parentToolResultEntryTimestamp: stringField(entry, "timestamp"),
		};
		if (!toolCallId || !call) {
			skipped.push({
				reason: "No matching OMP task tool call found in exported entries",
				toolCallId,
				parentSessionFile,
				parentAgentId,
				...resultEntry,
			});
			continue;
		}

		const details = recordField(message, "details") ?? {};
		const resultRecords = [
			...recordArrayField(details, "progress"),
			...recordArrayField(details, "results"),
		];
		if (resultRecords.length === 0) {
			skipped.push({
				reason: "OMP task result has no task agents",
				toolCallId,
				taskCallOrdinal: call.ordinal,
				parentSessionFile,
				parentAgentId,
				parentAssistantEntryId: call.assistantEntryId,
				...resultEntry,
			});
			continue;
		}

		const recordsByAgentId = new Map<string, JsonRecord>();
		for (const record of resultRecords) {
			const agentId = stringField(record, "id");
			if (!agentId) {
				skipped.push({
					reason: "OMP task record has no agent ID",
					toolCallId,
					taskCallOrdinal: call.ordinal,
					parentSessionFile,
					parentAgentId,
					parentAssistantEntryId: call.assistantEntryId,
					...resultEntry,
				});
				continue;
			}
			recordsByAgentId.set(agentId, { ...recordsByAgentId.get(agentId), ...record });
		}

		for (const [agentId, record] of recordsByAgentId) {
			const recordIndex = numberField(record, "index");
			const taskIndex = recordIndex !== undefined && Number.isInteger(recordIndex) && recordIndex >= 0 ? recordIndex : 0;
			const taskInputs = recordArrayField(call.args, "tasks");
			const request = taskInputs[taskIndex] ?? call.args;
			const outputPath = stringField(record, "outputPath");
			const defaultLogPath = join(dirname(parentSessionFile), basename(parentSessionFile, ".jsonl"), `${agentId}.jsonl`);
			const outputSiblingPath = outputPath ? join(dirname(outputPath), `${agentId}.jsonl`) : undefined;
			const sourceLogPath = outputSiblingPath && existsSync(outputSiblingPath) ? outputSiblingPath : defaultLogPath;
			let status = stringField(record, "status");
			if (!status && record["aborted"] === true) status = "aborted";
			if (!status && stringField(record, "error")) status = "failed";
			const exitCode = numberField(record, "exitCode");
			if (!status && exitCode !== undefined) status = exitCode === 0 ? "completed" : "failed";
			const candidate: TaskAgentCandidate = {
				sourceLogPath,
				toolCallId,
				taskCallOrdinal: call.ordinal,
				parentSessionFile,
				parentAgentId,
				parentAssistantEntryId: call.assistantEntryId,
				parentAssistantEntryTimestamp: call.assistantEntryTimestamp,
				parentAssistantEntryIndex: call.selectedEntryIndex,
				...resultEntry,
				agentId,
				agent: stringField(record, "agent") ?? stringField(call.args, "agent"),
				agentSource: stringField(record, "agentSource"),
				description: stringField(record, "description") ?? stringField(request, "description"),
				task: stringField(record, "task") ?? stringField(request, "assignment"),
				status,
				outputPath,
			};
			const key = `${toolCallId}\u0000${agentId}`;
			candidates.set(key, { ...candidates.get(key), ...candidate });
		}
	}

	return { exports: [...candidates.values()], skipped };
}

function truncateText(value: string | undefined, max = 80) {
	if (!value) return "";
	const singleLine = value.replace(/\s+/g, " ").trim();
	return singleLine.length > max ? `${singleLine.slice(0, max - 1)}…` : singleLine;
}

function escapeMd(value: unknown) {
	return String(value ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function escapeHtml(value: unknown) {
	return String(value ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#039;");
}

function buildIndexHtml(manifest: ExportManifest) {
	const items = [
		{ title: "Main session", file: manifest.main.file, meta: "main" },
		...manifest.subagents.map((item) => ({
			title: `Task agent ${item.index}${item.description ? ` · ${truncateText(item.description)}` : ""}`,
			file: item.file,
			meta: [
				item.agent ?? "task",
				item.agentId,
				`call #${item.taskCallOrdinal}`,
				item.parentAgentId ? `parent ${item.parentAgentId}` : undefined,
			].filter(Boolean).join(" · "),
		})),
	];

	const navItems = items.map((item, index) => `
			<a href="${escapeHtml(item.file)}" data-src="${escapeHtml(item.file)}" class="nav-item${index === 0 ? " active" : ""}">
				<span class="nav-title">${escapeHtml(item.title)}</span>
				<span class="nav-meta">${escapeHtml(item.meta)}</span>
			</a>`).join("\n");

	return `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<title>OMP export-all</title>
	<style>
		:root { --sidebar-width: 20%; color-scheme: dark; }
		* { box-sizing: border-box; }
		body { margin: 0; height: 100vh; overflow: hidden; font: 14px ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #11131a; color: #e6e6e6; }
		.layout { display: flex; height: 100vh; width: 100vw; }
		.sidebar { width: var(--sidebar-width); min-width: 220px; max-width: 60vw; display: flex; flex-direction: column; background: #171a22; border-right: 1px solid #2a2f3a; position: relative; }
		.header { display: flex; align-items: center; gap: 8px; padding: 12px; border-bottom: 1px solid #2a2f3a; }
		.header h1 { font-size: 14px; margin: 0; flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
		button { border: 1px solid #3a4050; background: #202431; color: #eee; border-radius: 6px; padding: 5px 8px; cursor: pointer; }
		button:hover { background: #2a3040; }
		.collapse-toggle { width: 30px; height: 30px; padding: 0; font-size: 22px; line-height: 1; font-weight: 700; }
		.nav { overflow: auto; padding: 8px; }
		.nav-item { display: block; color: inherit; text-decoration: none; padding: 10px; border-radius: 8px; margin-bottom: 6px; border: 1px solid transparent; }
		.nav-item:hover { background: #202431; }
		.nav-item.active { background: #263247; border-color: #4b6ea9; }
		.nav-title { display: block; font-weight: 650; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
		.nav-meta { display: block; margin-top: 3px; font-size: 12px; color: #aab0bd; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
		.resizer { width: 6px; cursor: col-resize; position: absolute; top: 0; right: -3px; bottom: 0; z-index: 5; }
		.resizer:hover, body.resizing .resizer { background: #4b6ea9; }
		.content { flex: 1; min-width: 0; display: flex; flex-direction: column; background: #0f1117; }
		.viewer-title { padding: 8px 12px; border-bottom: 1px solid #252a35; color: #cfd5e2; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
		iframe { width: 100%; height: 100%; border: 0; background: white; }
		body.resizing iframe { pointer-events: none; }
		body.resizing { user-select: none; cursor: col-resize; }
		body.collapsed .sidebar { width: 44px; min-width: 44px; }
		body.collapsed .header h1, body.collapsed .nav, body.collapsed .resizer { display: none; }
		body.collapsed .header { justify-content: center; padding: 8px 4px; }
	</style>
</head>
<body>
	<div class="layout">
		<aside class="sidebar" id="sidebar">
			<div class="header"><h1>OMP export-all</h1><button id="toggle" class="collapse-toggle" title="Collapse sidebar" aria-label="Collapse sidebar">‹</button></div>
			<nav class="nav" id="nav">${navItems}
			</nav>
			<div class="resizer" id="resizer" title="Drag to resize"></div>
		</aside>
		<main class="content">
			<div class="viewer-title" id="viewerTitle">Main session</div>
			<iframe id="viewer" src="${escapeHtml(manifest.main.file)}" title="Session viewer"></iframe>
		</main>
	</div>
	<script>
		const body = document.body;
		const sidebar = document.getElementById('sidebar');
		const resizer = document.getElementById('resizer');
		const toggle = document.getElementById('toggle');
		const viewer = document.getElementById('viewer');
		const viewerTitle = document.getElementById('viewerTitle');
		const nav = document.getElementById('nav');
		let lastWidth = '20%';
		const setSidebarWidth = (width) => {
			document.documentElement.style.setProperty('--sidebar-width', width);
		};

		nav.addEventListener('click', (event) => {
			const link = event.target.closest('a[data-src]');
			if (!link) return;
			event.preventDefault();
			document.querySelectorAll('.nav-item').forEach((item) => item.classList.remove('active'));
			link.classList.add('active');
			viewer.src = link.dataset.src;
			viewerTitle.textContent = link.querySelector('.nav-title')?.textContent || link.dataset.src;
		});

		toggle.addEventListener('click', () => {
			if (body.classList.contains('collapsed')) {
				body.classList.remove('collapsed');
				setSidebarWidth(lastWidth);
				toggle.title = 'Collapse sidebar';
				toggle.setAttribute('aria-label', 'Collapse sidebar');
				toggle.textContent = '‹';
			} else {
				lastWidth = getComputedStyle(sidebar).width;
				body.classList.add('collapsed');
				toggle.title = 'Expand sidebar';
				toggle.setAttribute('aria-label', 'Expand sidebar');
				toggle.textContent = '›';
			}
		});

		resizer.addEventListener('pointerdown', (event) => {
			event.preventDefault();
			resizer.setPointerCapture?.(event.pointerId);
			body.classList.add('resizing');
			const onMove = (moveEvent) => {
				const width = Math.max(220, Math.min(window.innerWidth * 0.6, moveEvent.clientX));
				lastWidth = width + 'px';
				setSidebarWidth(lastWidth);
			};
			const onUp = (upEvent) => {
				body.classList.remove('resizing');
				try { resizer.releasePointerCapture?.(upEvent.pointerId); } catch {}
				window.removeEventListener('pointermove', onMove);
				window.removeEventListener('pointerup', onUp);
				window.removeEventListener('pointercancel', onUp);
			};
			window.addEventListener('pointermove', onMove);
			window.addEventListener('pointerup', onUp);
			window.addEventListener('pointercancel', onUp);
		});
	</script>
</body>
</html>`;
}

function buildReadme(manifest: ExportManifest) {
	const lines = [
		"# OMP export-all",
		"",
		`Exported: ${manifest.exportedAt}`,
		`Format: ${manifest.format}`,
		`Main session: ${manifest.main.file}`,
		"",
	];

	if (manifest.subagents.length === 0) {
		lines.push("No OMP task session logs found in the exported session entries.", "");
	} else {
		lines.push("## OMP task sessions", "", "| # | file | agent ID | task call | called at | agent | task |", "|---:|---|---|---|---|---|---|");
		for (const item of manifest.subagents) {
			const agent = [item.agent, item.agentSource ? `[${item.agentSource}]` : undefined].filter(Boolean).join(" ");
			const call = `${item.toolCallId} (#${item.taskCallOrdinal})${item.parentAgentId ? `; parent ${item.parentAgentId}` : ""}`;
			lines.push(
				`| ${item.index} | ${escapeMd(item.file)} | ${escapeMd(item.agentId)} | ${escapeMd(call)} | ${escapeMd(item.parentAssistantEntryTimestamp ?? "")} | ${escapeMd(agent)} | ${escapeMd(truncateText(item.task))} |`,
			);
		}
		lines.push("");
	}

	if (manifest.skipped.length > 0) {
		lines.push("## Skipped", "", "| task call | agent | reason | task/log |", "|---|---|---|---|");
		for (const item of manifest.skipped) {
			const call = item.taskCallOrdinal === undefined ? item.toolCallId ?? "" : `${item.toolCallId ?? ""} (#${item.taskCallOrdinal})`;
			lines.push(`| ${escapeMd(call)} | ${escapeMd(item.agentId ?? item.agent ?? "")} | ${escapeMd(item.reason)} | ${escapeMd(truncateText(item.task ?? item.logPath))} |`);
		}
		lines.push("");
	}

	lines.push("See `manifest.json` for exact entry IDs, task call IDs, and source log paths.", "");
	return lines.join("\n");
}

type ExportAllResult = {
	folder: string;
	format: ExportFormat;
	indexPath?: string;
	subagentCount: number;
	skippedCount: number;
};

async function performExportAll(args: string, ctx: ExtensionCommandContext): Promise<ExportAllResult | undefined> {
	await ctx.waitForIdle();

	const sessionFile = ctx.sessionManager.getSessionFile();
	if (!sessionFile) {
		report(ctx, "No session file to export", "error");
		return undefined;
	}

	const { folder, format } = resolveExportTarget(args, ctx.cwd);
	if (existsSync(folder) && !statSync(folder).isDirectory()) {
		report(ctx, `Export target exists and is not a folder: ${folder}`, "error");
		return undefined;
	}

	await mkdir(folder, { recursive: true });
	report(ctx, `Exporting session and OMP task agents to ${folder}`, "info");

	const extension = format === "html" ? ".html" : ".jsonl";
	const mainOutput = join(folder, `main-session${extension}`);
	if (format === "html") await exportHtml(sessionFile, mainOutput, ctx.cwd);
	else await exportCurrentBranchJsonl(ctx.sessionManager, mainOutput, ctx.cwd);

	const entries: readonly unknown[] = format === "jsonl" ? ctx.sessionManager.getBranch() : ctx.sessionManager.getEntries();
	const initial = collectTaskExports(entries, sessionFile);
	const pendingCandidates = [...initial.exports];
	const skipped = [...initial.skipped];
	const exportedSourceLogs = new Set<string>();
	const usedStems = new Set<string>();
	const subagents: ExportedTaskAgent[] = [];

	for (let candidateIndex = 0; candidateIndex < pendingCandidates.length; candidateIndex++) {
		const candidate = pendingCandidates[candidateIndex];
		if (!candidate) continue;

		const sourceLogKey = resolve(candidate.sourceLogPath);
		if (exportedSourceLogs.has(sourceLogKey)) continue;
		exportedSourceLogs.add(sourceLogKey);
		if (!existsSync(candidate.sourceLogPath)) {
			skipped.push({ ...candidate, reason: "OMP task session log file does not exist", logPath: candidate.sourceLogPath });
			continue;
		}

		const pieces: string[] = [
			"task-session",
			String(subagents.length + 1).padStart(3, "0"),
			candidate.agent ? safePart(candidate.agent, "agent", 24) : "agent",
			safePart(candidate.agentId, "task", 48),
			`call-${safePart(candidate.toolCallId, "call", 18)}`,
		];
		const stem = uniqueStem(pieces.join("-"), usedStems);
		const outputPath = join(folder, `${stem}${extension}`);
		try {
			await exportSessionFile(candidate.sourceLogPath, outputPath, format, ctx.cwd);
			subagents.push({ ...candidate, index: subagents.length + 1, file: relative(folder, outputPath) || basename(outputPath) });
		} catch (error) {
			skipped.push({
				...candidate,
				reason: `Failed to export OMP task session: ${error instanceof Error ? error.message : String(error)}`,
				logPath: candidate.sourceLogPath,
			});
			continue;
		}

		try {
			const childSession = await readSessionFile(candidate.sourceLogPath);
			const childEntries = format === "jsonl" ? selectSessionBranch(childSession.entries) : childSession.entries;
			const nested = collectTaskExports(childEntries, candidate.sourceLogPath, candidate.agentId);
			pendingCandidates.push(...nested.exports);
			skipped.push(...nested.skipped);
		} catch (error) {
			skipped.push({
				...candidate,
				reason: `Failed to inspect nested OMP task sessions: ${error instanceof Error ? error.message : String(error)}`,
				logPath: candidate.sourceLogPath,
			});
		}
	}

	const sessionId = ctx.sessionManager.getSessionId?.();
	const sessionCwd = ctx.sessionManager.getCwd?.();
	const manifest: ExportManifest = {
		version: 2,
		exportedAt: new Date().toISOString(),
		format,
		folder,
		main: {
			file: relative(folder, mainOutput) || basename(mainOutput),
			sourceSessionFile: sessionFile,
			sessionId: typeof sessionId === "string" ? sessionId : undefined,
			cwd: typeof sessionCwd === "string" ? sessionCwd : ctx.cwd,
		},
		subagents,
		skipped,
	};

	await writeFile(join(folder, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	await writeFile(join(folder, "README.md"), buildReadme(manifest), "utf8");
	const indexPath = format === "html" ? join(folder, "index.html") : undefined;
	if (indexPath) await writeFile(indexPath, buildIndexHtml(manifest), "utf8");

	report(ctx, `Exported main session + ${subagents.length} OMP task session(s) to ${folder}`, subagents.length === 0 && skipped.length > 0 ? "warning" : "info");
	return { folder, format, indexPath, subagentCount: subagents.length, skippedCount: skipped.length };
}

async function exportAll(args: string, ctx: ExtensionCommandContext): Promise<void> {
	await performExportAll(args, ctx);
}

async function openInBrowser(pi: ExtensionAPI, filePath: string) {
	try {
		if (process.platform === "darwin") await pi.exec("open", [filePath]);
		else if (process.platform === "win32") await pi.exec("cmd", ["/c", "start", "", filePath]);
		else await pi.exec("xdg-open", [filePath]);
		return true;
	} catch {
		return false;
	}
}

async function exportAllOpen(args: string, ctx: ExtensionCommandContext, pi: ExtensionAPI): Promise<void> {
	const requested = parseFirstPathArg(args);
	if (requested?.toLowerCase().endsWith(".jsonl")) {
		report(ctx, "/export-all-open creates HTML; use a folder or .html path", "error");
		return;
	}

	const result = await performExportAll(args, ctx);
	if (!result?.indexPath) return;
	const opened = await openInBrowser(pi, result.indexPath);
	report(ctx, opened ? `Opened export: ${result.indexPath}` : `Wrote export index: ${result.indexPath}`, "info");
}

function buildRetrospectExportArg(args: string) {
	const requested = parseFirstPathArg(args);
	if (!requested) return join(tmpdir(), `omp-retrospect-${stamp()}.jsonl`);
	return requested.toLowerCase().endsWith(".jsonl") ? requested : `${requested}.jsonl`;
}

function buildRetrospectContext(ctx: ExtensionCommandContext) {
	const options = typeof ctx.getSystemPromptOptions === "function" ? ctx.getSystemPromptOptions() : undefined;
	return {
		cwd: ctx.cwd,
		generatedAt: new Date().toISOString(),
		contextFiles: options?.contextFiles?.map((file) => ({ path: file.path, content: file.content })) ?? [],
		skills: options?.skills?.map((skill) => ({
			name: skill.name,
			description: skill.description,
			filePath: skill.filePath,
			baseDir: skill.baseDir,
			disableModelInvocation: skill.disableModelInvocation,
			sourceInfo: skill.sourceInfo,
		})) ?? [],
	};
}

function buildRetrospectPrompt(exportFolder: string, contextPath: string) {
	return `Run a session retrospective. Output only the final summary; do not modify files.

A fresh /export-all JSONL export was already created here:
${exportFolder}

Additional loaded context/skill metadata was written here:
${contextPath}

Instructions:
- /retrospect has already run /export-all for this analysis. Do not run /export-all a second time.
- Do not use subagents.
- Read ${join(exportFolder, "manifest.json")} and ${contextPath} first.
- Read ${join(exportFolder, "main-session.jsonl")} and every subagent session file listed in manifest.json.
- Also inspect loaded AGENTS/CLAUDE context files and loaded skill files from ${contextPath}; focus especially on project AGENTS.md and skill SKILL.md files.
- If files are large, use read offsets or small bash/node scripts to extract relevant entries. Avoid dumping huge files.

Produce only a concise summary with these sections:

## Skill behavior issues
- List any skill that showed incorrect, wasteful, or outdated behavior.
- Include evidence: session file/subagent file + relevant turn/tool call/quote.
- Include suggested fix.
- If none found, say "None found."

## AGENTS/skills guidance conflicts or redundancy
- Compare loaded AGENTS/CLAUDE guidance against loaded skills.
- Surface conflicting or redundant instructions, especially project AGENTS.md vs skills.
- Include evidence: file paths + quoted conflicting/redundant text.
- Include suggested resolution.
- If none found, say "None found."

Do not include implementation details, export details, or unrelated observations.`;
}

async function retrospect(args: string, ctx: ExtensionCommandContext, pi: ExtensionAPI): Promise<void> {
	const exportArg = buildRetrospectExportArg(args);
	const result = await performExportAll(exportArg, ctx);
	if (!result) return;

	const contextPath = join(result.folder, "retrospect-context.json");
	await writeFile(contextPath, `${JSON.stringify(buildRetrospectContext(ctx), null, 2)}\n`, "utf8");
	pi.sendUserMessage(buildRetrospectPrompt(result.folder, contextPath));
	report(ctx, "Queued retrospective summary prompt", "info");
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("export-all", {
		description: "Export current session plus referenced OMP task sessions into one folder",
		argumentHint: "[folder|file.html|file.jsonl]",
		handler: exportAll,
	});

	pi.registerCommand("export-all-open", {
		description: "Export current session plus OMP task sessions and open index.html",
		argumentHint: "[folder|file.html]",
		handler: (args, ctx) => exportAllOpen(args, ctx, pi),
	});

	pi.registerCommand("retrospect", {
		description: "Export all session logs and summarize skill/guidance issues",
		argumentHint: "[folder]",
		handler: (args, ctx) => retrospect(args, ctx, pi),
	});
}
