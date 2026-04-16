import type { ExtensionAPI, ExtensionCommandContext } from "@mariozechner/pi-coding-agent";
import { formatSubagentsConfig, loadSubagentsConfig } from "./config";
import { registerSubagentCommands } from "./commands";
import { registerSubagentInitCommand } from "./init";
import { registerSubagentTool } from "./tool";

function report(
	ctx: { hasUI: boolean; ui: { notify(message: string, level: "info" | "warning" | "error"): void } },
	message: string,
	level: "info" | "warning" | "error",
) {
	if (ctx.hasUI) ctx.ui.notify(message, level);
	else if (level === "error") console.error(message);
	else console.log(message);
}

export default function (pi: ExtensionAPI) {
	registerSubagentTool(pi);
	registerSubagentCommands(pi);
	registerSubagentInitCommand(pi);

	pi.registerCommand("subagents:show", {
		description: "Show the resolved subagents config",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			try {
				const config = loadSubagentsConfig(ctx.cwd);
				report(ctx, `Subagents config\n${formatSubagentsConfig(config)}`, "info");
			} catch (error) {
				report(ctx, error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
