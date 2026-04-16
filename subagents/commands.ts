import type { ExtensionAPI, ExtensionCommandContext } from "@mariozechner/pi-coding-agent";

function unavailable(ctx: ExtensionCommandContext) {
	ctx.ui.notify("/s:l, /s:s, and /s:d are temporarily unavailable. Please use the subagent tool directly.", "warning");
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
}
