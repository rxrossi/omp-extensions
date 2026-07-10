import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

const SESSION_VERSION = 3;

type ExportFormat = "html" | "jsonl";

type MainCallInfo = {
	ordinal: number;
	selectedEntryIndex: number;
	toolCallId: string;
	toolName: "subagent" | "subagents_parallel";
	args: Record<string, any>;
	assistantEntryId: string;
	assistantEntryTimestamp?: string;
	assistantMessageTimestamp?: number;
};

type SubagentExport = {
	index: number;
	file: string;
	sourceLogPath: string;
	toolName: string;
	toolCallId: string;
	mainCallOrdinal: number;
	mainAssistantEntryId: string;
	mainAssistantEntryTimestamp?: string;
	mainAssistantEntryIndex: number;
	mainToolResultEntryId?: string;
	mainToolResultEntryTimestamp?: string;
	profile?: string;
	label?: string;
	task?: string;
	status?: string;
	parallelJobIndex?: number;
};

type SkippedSubagent = {
	reason: string;
	toolName?: string;
	toolCallId?: string;
	mainCallOrdinal?: number;
	mainAssistantEntryId?: string;
	mainToolResultEntryId?: string;
	profile?: string;
	label?: string;
	task?: string;
	logPath?: string;
	parallelJobIndex?: number;
};

function isRecord(value: unknown): value is Record<string, any> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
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

function getPiInvocation(args: string[]) {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) return { command: process.execPath, args };
	return { command: "omp", args };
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
	const invocation = getPiInvocation(["--export", inputPath, outputPath]);
	await run(invocation.command, invocation.args, cwd);
}

async function exportCurrentBranchJsonl(sessionManager: any, outputPath: string, cwd: string) {
	await mkdir(dirname(outputPath), { recursive: true });
	const header = {
		type: "session",
		version: Number(sessionManager.getHeader?.()?.version) || SESSION_VERSION,
		id: sessionManager.getSessionId?.(),
		timestamp: new Date().toISOString(),
		cwd: sessionManager.getCwd?.() ?? cwd,
	};

	const entries = typeof sessionManager.getBranch === "function" ? sessionManager.getBranch() : [];
	const lines = [JSON.stringify(header)];
	let prevId: string | null = null;
	for (const entry of entries) {
		lines.push(JSON.stringify({ ...entry, parentId: prevId }));
		prevId = typeof entry?.id === "string" ? entry.id : prevId;
	}
	await writeFile(outputPath, `${lines.join("\n")}\n`, "utf8");
}

async function exportJsonlBranchFromFile(sourcePath: string, outputPath: string) {
	const text = await readFile(sourcePath, "utf8");
	const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
	if (lines.length === 0) throw new Error("Empty session file");

	const header = JSON.parse(lines[0]);
	if (!isRecord(header) || header.type !== "session") throw new Error("Source is not an OMP session JSONL file");

	const entries = lines.slice(1).map((line) => JSON.parse(line)).filter(isRecord);
	const byId = new Map<string, Record<string, any>>();
	for (const entry of entries) {
		if (typeof entry.id === "string") byId.set(entry.id, entry);
	}

	const branch: Record<string, any>[] = [];
	let current = entries.findLast((entry) => typeof entry.id === "string");
	while (current) {
		branch.push(current);
		const parentId = typeof current.parentId === "string" ? current.parentId : undefined;
		current = parentId ? byId.get(parentId) : undefined;
	}
	branch.reverse();

	const exportedHeader = {
		...header,
		version: Number(header.version) || SESSION_VERSION,
		timestamp: new Date().toISOString(),
	};
	const outputLines = [JSON.stringify(exportedHeader)];
	let prevId: string | null = null;
	for (const entry of branch) {
		outputLines.push(JSON.stringify({ ...entry, parentId: prevId }));
		prevId = typeof entry.id === "string" ? entry.id : prevId;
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

function shortId(value: unknown) {
	return safePart(typeof value === "string" ? value : undefined, "unknown", 18);
}

function uniqueStem(base: string, used: Set<string>) {
	let stem = base.slice(0, 180).replace(/[-_.]+$/g, "") || "subagent-session";
	let candidate = stem;
	let suffix = 2;
	while (used.has(candidate)) {
		candidate = `${stem}-${suffix}`;
		suffix++;
	}
	used.add(candidate);
	return candidate;
}

function collectSubagentCalls(entries: any[]) {
	const calls = new Map<string, MainCallInfo>();
	let ordinal = 0;
	entries.forEach((entry, index) => {
		if (entry?.type !== "message" || entry.message?.role !== "assistant" || !Array.isArray(entry.message.content)) return;
		for (const block of entry.message.content) {
			if (!isRecord(block) || block.type !== "toolCall") continue;
			if (block.name !== "subagent" && block.name !== "subagents_parallel") continue;
			if (typeof block.id !== "string") continue;
			ordinal++;
			calls.set(block.id, {
				ordinal,
				selectedEntryIndex: index + 1,
				toolCallId: block.id,
				toolName: block.name,
				args: isRecord(block.arguments) ? block.arguments : {},
				assistantEntryId: String(entry.id ?? ""),
				assistantEntryTimestamp: typeof entry.timestamp === "string" ? entry.timestamp : undefined,
				assistantMessageTimestamp: typeof entry.message.timestamp === "number" ? entry.message.timestamp : undefined,
			});
		}
	});
	return calls;
}

function getArgJob(call: MainCallInfo | undefined, index: number) {
	const jobs = Array.isArray(call?.args?.jobs) ? call?.args?.jobs : [];
	return isRecord(jobs[index]) ? jobs[index] : undefined;
}

function collectSubagentExports(entries: any[]) {
	const calls = collectSubagentCalls(entries);
	const exports: Array<Omit<SubagentExport, "index" | "file">> = [];
	const skipped: SkippedSubagent[] = [];

	for (const entry of entries) {
		if (entry?.type !== "message" || entry.message?.role !== "toolResult") continue;
		const message = entry.message;
		if (message.toolName !== "subagent" && message.toolName !== "subagents_parallel") continue;
		const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
		const call = toolCallId ? calls.get(toolCallId) : undefined;
		const details = isRecord(message.details) ? message.details : {};
		const resultEntry = {
			mainToolResultEntryId: typeof entry.id === "string" ? entry.id : undefined,
			mainToolResultEntryTimestamp: typeof entry.timestamp === "string" ? entry.timestamp : undefined,
		};

		if (!toolCallId || !call) {
			skipped.push({ reason: "No matching subagent tool call found in exported main entries", toolName: message.toolName, toolCallId, ...resultEntry });
			continue;
		}

		if (message.toolName === "subagent") {
			const logPath = typeof details.logPath === "string" ? details.logPath : undefined;
			const base = {
				toolName: message.toolName,
				toolCallId,
				mainCallOrdinal: call.ordinal,
				mainAssistantEntryId: call.assistantEntryId,
				mainAssistantEntryTimestamp: call.assistantEntryTimestamp,
				mainAssistantEntryIndex: call.selectedEntryIndex,
				...resultEntry,
				profile: typeof details.profile === "string" ? details.profile : typeof call.args.profile === "string" ? call.args.profile : undefined,
				task: typeof details.task === "string" ? details.task : typeof call.args.task === "string" ? call.args.task : undefined,
				status: typeof details.status === "string" ? details.status : undefined,
			};
			if (!logPath) skipped.push({ ...base, reason: "Subagent result has no logPath" });
			else exports.push({ ...base, sourceLogPath: logPath });
			continue;
		}

		const jobs = Array.isArray(details.jobs) ? details.jobs : [];
		if (jobs.length === 0) {
			skipped.push({
				reason: "Parallel subagent result has no job log paths",
				toolName: message.toolName,
				toolCallId,
				mainCallOrdinal: call.ordinal,
				mainAssistantEntryId: call.assistantEntryId,
				...resultEntry,
			});
			continue;
		}

		jobs.forEach((job: unknown, fallbackIndex: number) => {
			const jobRecord = isRecord(job) ? job : {};
			const jobIndex = typeof jobRecord.index === "number" ? jobRecord.index : fallbackIndex;
			const argJob = getArgJob(call, jobIndex);
			const logPath = typeof jobRecord.logPath === "string" ? jobRecord.logPath : undefined;
			const base = {
				toolName: message.toolName,
				toolCallId,
				mainCallOrdinal: call.ordinal,
				mainAssistantEntryId: call.assistantEntryId,
				mainAssistantEntryTimestamp: call.assistantEntryTimestamp,
				mainAssistantEntryIndex: call.selectedEntryIndex,
				...resultEntry,
				parallelJobIndex: jobIndex,
				profile: typeof jobRecord.profile === "string" ? jobRecord.profile : typeof argJob?.profile === "string" ? argJob.profile : undefined,
				label: typeof jobRecord.label === "string" ? jobRecord.label : typeof argJob?.label === "string" ? argJob.label : undefined,
				task: typeof jobRecord.task === "string" ? jobRecord.task : typeof argJob?.task === "string" ? argJob.task : undefined,
				status: typeof jobRecord.status === "string" ? jobRecord.status : undefined,
			};
			if (!logPath) skipped.push({ ...base, reason: "Parallel subagent job has no logPath" });
			else exports.push({ ...base, sourceLogPath: logPath });
		});
	}

	return { exports, skipped };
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

function buildIndexHtml(manifest: any) {
	const items = [
		{ title: "Main session", file: manifest.main.file, meta: "main" },
		...manifest.subagents.map((item: any) => ({
			title: `Subagent ${item.index}${item.label ? ` · ${item.label}` : ""}`,
			file: item.file,
			meta: `${item.profile ?? "subagent"}${item.mainCallOrdinal ? ` · call #${item.mainCallOrdinal}` : ""}`,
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

function buildReadme(manifest: any) {
	const lines = [
		"# OMP export-all",
		"",
		`Exported: ${manifest.exportedAt}`,
		`Format: ${manifest.format}`,
		`Main session: ${manifest.main.file}`,
		"",
	];

	if (manifest.subagents.length === 0) {
		lines.push("No subagent session logs found in the exported main entries.", "");
	} else {
		lines.push("## Subagent sessions", "", "| # | file | main call | called at | profile/label | task |", "|---:|---|---|---|---|---|");
		for (const item of manifest.subagents) {
			const profile = [item.profile, item.label ? `[${item.label}]` : undefined].filter(Boolean).join(" ");
			lines.push(
				`| ${item.index} | ${escapeMd(item.file)} | ${escapeMd(item.toolCallId)} (#${item.mainCallOrdinal}) | ${escapeMd(item.mainAssistantEntryTimestamp ?? "")} | ${escapeMd(profile)} | ${escapeMd(truncateText(item.task))} |`,
			);
		}
		lines.push("");
	}

	if (manifest.skipped.length > 0) {
		lines.push("## Skipped", "", "| main call | reason | task/log |", "|---|---|---|");
		for (const item of manifest.skipped) {
			lines.push(`| ${escapeMd(item.toolCallId ?? "")} | ${escapeMd(item.reason)} | ${escapeMd(truncateText(item.task ?? item.logPath))} |`);
		}
		lines.push("");
	}

	lines.push("See `manifest.json` for exact entry IDs, timestamps, tool call IDs, and source log paths.", "");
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
	report(ctx, `Exporting session and subagents to ${folder}`, "info");

	const extension = format === "html" ? ".html" : ".jsonl";
	const mainOutput = join(folder, `main-session${extension}`);
	if (format === "html") await exportHtml(sessionFile, mainOutput, ctx.cwd);
	else await exportCurrentBranchJsonl(ctx.sessionManager, mainOutput, ctx.cwd);

	const entries = format === "jsonl" ? ctx.sessionManager.getBranch() : ctx.sessionManager.getEntries();
	const { exports: subagentCandidates, skipped } = collectSubagentExports(entries);
	const usedStems = new Set<string>();
	const subagents: SubagentExport[] = [];

	for (const candidate of subagentCandidates) {
		if (!existsSync(candidate.sourceLogPath)) {
			skipped.push({ ...candidate, reason: "Subagent log file does not exist", logPath: candidate.sourceLogPath });
			continue;
		}

		const pieces = [
			"subagent-session",
			String(subagents.length + 1).padStart(3, "0"),
			candidate.toolName === "subagents_parallel" ? "parallel" : undefined,
			candidate.parallelJobIndex !== undefined ? `job-${candidate.parallelJobIndex + 1}` : undefined,
			candidate.profile ? safePart(candidate.profile, "profile", 24) : undefined,
			candidate.label ? safePart(candidate.label, "label", 32) : undefined,
			`call-${shortId(candidate.toolCallId)}`,
		].filter(Boolean) as string[];
		const stem = uniqueStem(pieces.join("-"), usedStems);
		const outputPath = join(folder, `${stem}${extension}`);
		try {
			await exportSessionFile(candidate.sourceLogPath, outputPath, format, ctx.cwd);
			subagents.push({ ...candidate, index: subagents.length + 1, file: relative(folder, outputPath) || basename(outputPath) });
		} catch (error) {
			skipped.push({
				...candidate,
				reason: `Failed to export subagent: ${error instanceof Error ? error.message : String(error)}`,
				logPath: candidate.sourceLogPath,
			});
		}
	}

	const manifest = {
		version: 1,
		exportedAt: new Date().toISOString(),
		format,
		folder,
		main: {
			file: relative(folder, mainOutput) || basename(mainOutput),
			sourceSessionFile: sessionFile,
			sessionId: ctx.sessionManager.getSessionId?.(),
			cwd: ctx.sessionManager.getCwd?.() ?? ctx.cwd,
		},
		subagents,
		skipped,
	};

	await writeFile(join(folder, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	await writeFile(join(folder, "README.md"), buildReadme(manifest), "utf8");
	const indexPath = format === "html" ? join(folder, "index.html") : undefined;
	if (indexPath) await writeFile(indexPath, buildIndexHtml(manifest), "utf8");

	report(ctx, `Exported main session + ${subagents.length} subagent session(s) to ${folder}`, subagents.length === 0 && skipped.length > 0 ? "warning" : "info");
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
		description: "Export current session plus referenced subagent sessions into one folder",
		argumentHint: "[folder|file.html|file.jsonl]",
		handler: exportAll,
	});

	pi.registerCommand("export-all-open", {
		description: "Export current session plus subagent sessions and open index.html",
		argumentHint: "[folder|file.html]",
		handler: (args, ctx) => exportAllOpen(args, ctx, pi),
	});

	pi.registerCommand("retrospect", {
		description: "Export all session logs and summarize skill/guidance issues",
		argumentHint: "[folder]",
		handler: (args, ctx) => retrospect(args, ctx, pi),
	});
}
