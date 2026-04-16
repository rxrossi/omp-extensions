import type { ExtensionAPI, ExtensionCommandContext } from "@mariozechner/pi-coding-agent";
import { formatSubagentsConfig, loadSubagentsConfig } from "./config";
import { registerSubagentCommands } from "./commands";
import { registerSubagentInitCommand } from "./init";
import { parseStressHarnessArgs, runStressHarness } from "./stress-harness";
import { registerSubagentTool } from "./tool";

function report(ctx: { hasUI: boolean; ui: { notify(message: string, level: "info" | "warning" | "error"): void } }, message: string, level: "info" | "warning" | "error") {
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

	pi.registerCommand("subagents:stress", {
		description: "Run the subagents bounded-memory stress harness. Optional flags: --stdout-events N --stdout-chars N --assistant-events N --assistant-chars N --actions N",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			try {
				const argv = args.trim() ? args.trim().split(/\s+/) : [];
				const output = runStressHarness(parseStressHarnessArgs(argv)).join("\n");
				report(ctx, output, "info");
			} catch (error) {
				report(ctx, error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
