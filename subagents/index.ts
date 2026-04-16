import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { formatSubagentsConfig, loadSubagentsConfig } from "./config";

export default function (pi: ExtensionAPI) {
	pi.registerCommand("subagents:show", {
		description: "Show the resolved subagents config",
		handler: async (_args, ctx) => {
			try {
				const config = loadSubagentsConfig(ctx.cwd);
				const message = `Subagents config\n${formatSubagentsConfig(config)}`;
				if (ctx.hasUI) ctx.ui.notify(message, "info");
				else console.log(message);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (ctx.hasUI) ctx.ui.notify(message, "error");
				else console.error(message);
			}
		},
	});
}
