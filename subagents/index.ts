import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { formatSubagentsConfig, loadSubagentsConfig } from "./config";
import { runSubagent } from "./runner";

function report(ctx: { hasUI: boolean; ui: { notify(message: string, level: "info" | "warning" | "error"): void } }, message: string, level: "info" | "warning" | "error") {
	if (ctx.hasUI) ctx.ui.notify(message, level);
	else {
		if (level === "error") console.error(message);
		else console.log(message);
	}
}

function formatSubagentMessage(result: Awaited<ReturnType<typeof runSubagent>>) {
	if (result.status === "completed") {
		return result.output.trim() || "Subagent completed successfully.";
	}

	const heading = result.status === "aborted" ? "Aborted" : "Error";
	const body = result.output.trim() || result.stderr.trim() || `Subagent ${result.status}.`;
	return `## ${heading}\n${body}`;
}

function registerSubagentCommand(pi: ExtensionAPI, name: string, profileName: "light" | "standard" | "deep") {
	pi.registerCommand(name, {
		description: `Run a ${profileName} subagent`,
		handler: async (args, ctx) => {
			const prompt = args.trim();
			if (!prompt) {
				report(ctx, `Usage: /${name} <prompt>`, "warning");
				return;
			}

			let config;
			try {
				config = loadSubagentsConfig(ctx.cwd);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				report(ctx, message, "error");
				return;
			}

			try {
				const result = await runSubagent(pi, ctx, profileName, config.profiles[profileName], prompt);
				pi.sendMessage(
					{
						customType: "subagent-result",
						content: formatSubagentMessage(result),
						display: true,
						details: {
							profile: result.profile,
							model: result.model,
							thinking: result.thinking,
							cwd: result.cwd,
							task: result.task,
							status: result.status,
							filesChanged: [],
						},
					},
					{ triggerTurn: false },
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				report(ctx, message, "error");
				pi.sendMessage(
					{
						customType: "subagent-result",
						content: `## Error\n${message}`,
						display: true,
						details: {
							profile: profileName,
							model: config?.profiles[profileName]?.model,
							thinking: config?.profiles[profileName]?.thinking,
							cwd: ctx.cwd,
							task: prompt,
							status: "failed",
							filesChanged: [],
						},
					},
					{ triggerTurn: false },
				);
			}
		},
	});
}

export default function (pi: ExtensionAPI) {
	registerSubagentCommand(pi, "s:l", "light");
	registerSubagentCommand(pi, "s:s", "standard");
	registerSubagentCommand(pi, "s:d", "deep");

	pi.registerCommand("subagents:show", {
		description: "Show the resolved subagents config",
		handler: async (_args, ctx) => {
			try {
				const config = loadSubagentsConfig(ctx.cwd);
				const message = `Subagents config\n${formatSubagentsConfig(config)}`;
				report(ctx, message, "info");
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				report(ctx, message, "error");
			}
		},
	});
}
