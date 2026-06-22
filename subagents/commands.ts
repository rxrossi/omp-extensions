import type { ExtensionAPI, ExtensionCommandContext } from "@mariozechner/pi-coding-agent";
import { exportSubagentLogHtml, getSubagentLogDir, listSubagentLogFiles, readSubagentLogText, resolveSubagentLog } from "./logs";

function unavailable(ctx: ExtensionCommandContext) {
	ctx.ui.notify("/s:l, /s:s, and /s:d are temporarily unavailable. Please use the subagent tool directly.", "warning");
}

function report(ctx: ExtensionCommandContext, message: string, level: "info" | "warning" | "error" = "info") {
	if (ctx.hasUI) ctx.ui.notify(message, level);
	else if (level === "error") console.error(message);
	else console.log(message);
}

function formatLogChoice(log: { id: string; createdAt: string; profile: string; label?: string; task: string; path: string }) {
	const label = log.label ? ` [${log.label}]` : "";
	const task = log.task.replace(/\s+/g, " ").slice(0, 80);
	return `${log.createdAt || "unknown"} ${log.profile}${label} ${task} — ${log.path}`;
}

async function openInBrowser(pi: ExtensionAPI, filePath: string) {
	try {
		if (process.platform === "darwin") {
			await pi.exec("open", [filePath]);
			return true;
		}
		if (process.platform === "win32") {
			await pi.exec("cmd", ["/c", "start", "", filePath]);
			return true;
		}
		await pi.exec("xdg-open", [filePath]);
		return true;
	} catch {
		return false;
	}
}

export function registerSubagentCommands(pi: ExtensionAPI) {
	pi.registerCommand("s:l", {
		description: "Run a light subagent via /s:l <prompt>",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			unavailable(ctx);
		},
	});

	pi.registerCommand("s:s", {
		description: "Run a standard subagent via /s:s <prompt>",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			unavailable(ctx);
		},
	});

	pi.registerCommand("s:d", {
		description: "Run a deep subagent via /s:d <prompt>",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			unavailable(ctx);
		},
	});

	pi.registerCommand("subagents:log", {
		description: "Open a subagent execution log. Usage: /subagents:log [latest|list|raw|html <id|path>]",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			try {
				const tokens = args.trim() ? args.trim().split(/\s+/) : [];
				const mode = tokens[0] || "html";

				if (mode === "list") {
					const logs = await listSubagentLogFiles();
					if (logs.length === 0) return report(ctx, `No subagent logs found in ${getSubagentLogDir()}`, "warning");
					if (!ctx.hasUI) {
						console.log(logs.map(formatLogChoice).join("\n"));
						return;
					}
					const choice = await ctx.ui.select("Open subagent log", logs.map(formatLogChoice));
					if (!choice) return;
					const log = logs.find((item) => choice.endsWith(item.path));
					if (!log) return report(ctx, `No matching subagent log. Log dir: ${getSubagentLogDir()}`, "error");
					const htmlPath = await exportSubagentLogHtml(log.path);
					const opened = await openInBrowser(pi, htmlPath);
					if (!opened) report(ctx, `Wrote HTML log: ${htmlPath}`, "info");
					return;
				}

				if (mode === "raw") {
					const target = tokens.slice(1).join(" ");
					const log = await resolveSubagentLog(target || "latest");
					if (!log) return report(ctx, `No matching subagent log. Log dir: ${getSubagentLogDir()}`, "error");
					const text = await readSubagentLogText(log.path);
					if (ctx.hasUI) await ctx.ui.editor(`Subagent log: ${log.path}`, text);
					else console.log(text);
					return;
				}

				const target = mode === "html" ? tokens.slice(1).join(" ") : args.trim();
				const log = await resolveSubagentLog(target || "latest");
				if (!log) return report(ctx, `No matching subagent log. Log dir: ${getSubagentLogDir()}`, "error");
				const htmlPath = await exportSubagentLogHtml(log.path);
				if (ctx.hasUI) {
					const opened = await openInBrowser(pi, htmlPath);
					report(ctx, opened ? `Opened HTML log: ${htmlPath}` : `Wrote HTML log: ${htmlPath}`, "info");
				} else {
					console.log(htmlPath);
				}
			} catch (error) {
				report(ctx, error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
