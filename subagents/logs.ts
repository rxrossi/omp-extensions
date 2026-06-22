import { spawn } from "node:child_process";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

export type SubagentLogMeta = {
	path: string;
	id: string;
	createdAt: string;
	profile: string;
	cwd: string;
	task: string;
	label?: string;
};

const NATIVE_LOG_DIR = path.join(tmpdir(), "pi-subagents", "sessions");
const LEGACY_LOG_DIR = path.join(tmpdir(), "pi-subagents", "logs");
const recentLogs: SubagentLogMeta[] = [];

function getPiInvocation(args: string[]) {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

function pushRecent(meta: SubagentLogMeta) {
	recentLogs.unshift(meta);
	recentLogs.splice(50);
}

async function ensureLogDir() {
	await mkdir(NATIVE_LOG_DIR, { recursive: true });
}

async function collectJsonlFiles(root: string): Promise<string[]> {
	const entries = await readdir(root, { withFileTypes: true });
	const files: string[] = [];
	for (const entry of entries) {
		const fullPath = path.join(root, entry.name);
		if (entry.isDirectory()) {
			files.push(...(await collectJsonlFiles(fullPath)));
			continue;
		}
		if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(fullPath);
	}
	return files;
}

async function readFirstJsonLine(filePath: string) {
	return await new Promise<string>((resolve) => {
		const stream = createReadStream(filePath, { encoding: "utf8", start: 0, end: 8191 });
		let data = "";
		let done = false;
		const finish = (value: string) => {
			if (done) return;
			done = true;
			resolve(value);
		};
		stream.on("data", (chunk) => {
			data += String(chunk);
			const newline = data.indexOf("\n");
			if (newline >= 0) {
				stream.destroy();
				finish(data.slice(0, newline));
			}
		});
		stream.on("close", () => finish(data.split("\n")[0] ?? ""));
		stream.on("error", () => finish(""));
	});
}

async function metaFromLogFile(filePath: string): Promise<SubagentLogMeta | undefined> {
	try {
		const firstLine = await readFirstJsonLine(filePath);
		const parsed = JSON.parse(firstLine) as Partial<SubagentLogMeta>;
		const stats = await stat(filePath);
		return {
			path: filePath,
			id: typeof parsed.id === "string" ? parsed.id : path.basename(filePath),
			createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : stats.mtime.toISOString(),
			profile: typeof parsed.profile === "string" ? parsed.profile : "subagent",
			cwd: typeof parsed.cwd === "string" ? parsed.cwd : "",
			task: typeof parsed.task === "string" ? parsed.task : "",
			label: typeof parsed.label === "string" ? parsed.label : undefined,
		};
	} catch {
		return undefined;
	}
}

export function getSubagentLogDir() {
	return NATIVE_LOG_DIR;
}

export function registerRecentSubagentLog(meta: SubagentLogMeta) {
	pushRecent(meta);
}

export async function createSubagentRunDir() {
	await ensureLogDir();
	const runDir = path.join(NATIVE_LOG_DIR, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`);
	await mkdir(runDir, { recursive: true });
	return runDir;
}

export async function discoverSubagentLogFile(runDir: string) {
	try {
		const files = await collectJsonlFiles(runDir);
		if (files.length === 0) return undefined;
		const ranked = await Promise.all(
			files.map(async (filePath) => ({ filePath, stats: await stat(filePath) })),
		);
		ranked.sort((a, b) => b.stats.mtimeMs - a.stats.mtimeMs);
		return ranked[0]?.filePath;
	} catch {
		return undefined;
	}
}

export function getRecentSubagentLogs() {
	return [...recentLogs];
}

export async function listSubagentLogFiles(): Promise<SubagentLogMeta[]> {
	await ensureLogDir();
	const files = [
		...(existsSync(NATIVE_LOG_DIR) ? await collectJsonlFiles(NATIVE_LOG_DIR) : []),
		...(existsSync(LEGACY_LOG_DIR) ? await collectJsonlFiles(LEGACY_LOG_DIR) : []),
	];
	const metas = (await Promise.all(files.map((filePath) => metaFromLogFile(filePath)))).filter((meta): meta is SubagentLogMeta => Boolean(meta));
	return metas.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function resolveSubagentLog(identifier?: string): Promise<SubagentLogMeta | undefined> {
	const needle = identifier?.trim();
	const recent = getRecentSubagentLogs();
	if (!needle || needle === "latest") return recent[0] ?? (await listSubagentLogFiles())[0];
	if (path.isAbsolute(needle) && existsSync(needle)) {
		return (await metaFromLogFile(needle)) ?? { path: needle, id: path.basename(needle), createdAt: "", profile: "subagent", cwd: "", task: "" };
	}
	const all = [...recent, ...(await listSubagentLogFiles())];
	return all.find((log) => log.id.startsWith(needle) || path.basename(log.path).startsWith(needle) || log.path === needle);
}

export async function readSubagentLogText(logPath: string, maxChars = 2 * 1024 * 1024) {
	const text = await readFile(logPath, "utf8");
	if (text.length <= maxChars) return text;
	return `[log truncated for viewer to last ${maxChars} chars; full file: ${logPath}]\n${text.slice(-maxChars)}`;
}

export async function exportSubagentLogHtml(logPath: string, outputPath?: string) {
	await ensureLogDir();
	const htmlPath = outputPath ?? logPath.replace(/\.jsonl$/i, ".html");
	const firstLine = await readFirstJsonLine(logPath);
	if (firstLine.trim().startsWith('{"type":"session"')) {
		const invocation = getPiInvocation(["--export", logPath, htmlPath]);
		await new Promise<void>((resolve, reject) => {
			const proc = spawn(invocation.command, invocation.args, {
				cwd: process.cwd(),
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let stderr = "";
			proc.stderr.on("data", (chunk) => {
				stderr += String(chunk);
			});
			proc.on("error", reject);
			proc.on("close", (code) => {
				if (code === 0) resolve();
				else reject(new Error(stderr.trim() || `pi export failed with exit code ${code ?? 1}`));
			});
		});
		return htmlPath;
	}

	const raw = await readFile(logPath, "utf8");
	const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/><title>Legacy subagent log</title><style>body{font-family:ui-sans-serif,system-ui,sans-serif;margin:0;padding:16px;background:#111;color:#ddd}pre{white-space:pre-wrap;word-break:break-word}</style></head><body><h1>Legacy subagent log</h1><p>Native export unavailable for this older log format.</p><pre>${raw.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")}</pre></body></html>`;
	await import("node:fs/promises").then(({ writeFile }) => writeFile(htmlPath, html, "utf8"));
	return htmlPath;
}
