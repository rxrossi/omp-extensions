import { writeFileSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@mariozechner/pi-coding-agent";

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'"'"'`)}'`;
}

type AssistantLikeMessage = {
	role?: unknown;
	stopReason?: unknown;
	content?: Array<{ type?: unknown; text?: unknown }>;
};

function getAssistantText(message: AssistantLikeMessage): string {
	if (!("role" in message) || message.role !== "assistant") return "";

	return (message.content ?? [])
		.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n")
		.trim();
}

function findLastAssistantReply(ctx: ExtensionContext): { text?: string; incomplete?: string } {
	const branch = ctx.sessionManager.getBranch();

	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "message") continue;

		const message = entry.message;
		if (!("role" in message) || message.role !== "assistant") continue;

		const text = getAssistantText(message);
		if (!text) continue;

		if (typeof message.stopReason === "string" && message.stopReason !== "stop") {
			return { text, incomplete: message.stopReason };
		}

		return { text };
	}

	return {};
}

function openInExternalEditor(initialText: string): { ok: true; text: string } | { ok: false; error: string } {
	const editorCmd = process.env.VISUAL || process.env.EDITOR;
	if (!editorCmd) {
		return { ok: false, error: "No external editor configured. Set $VISUAL or $EDITOR." };
	}

	const tmpFile = join(tmpdir(), `omp-last-reply-${Date.now()}.md`);

	try {
		writeFileSync(tmpFile, initialText, "utf-8");
		const result = spawnSync(`${editorCmd} ${shellQuote(tmpFile)}`, {
			stdio: "inherit",
			shell: true,
		});

		if (result.status !== 0) {
			return { ok: false, error: `External editor exited with status ${result.status ?? "unknown"}.` };
		}

		return { ok: true, text: readFileSync(tmpFile, "utf-8").replace(/\n$/, "") };
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : "Failed to open external editor.",
		};
	} finally {
		try {
			unlinkSync(tmpFile);
		} catch {
			// Ignore cleanup errors.
		}
	}
}

type LastReplyContext = ExtensionContext | ExtensionCommandContext;

async function loadLastReply(ctx: LastReplyContext, options?: { openInEditor?: boolean }) {
	if (!ctx.hasUI) {
		ctx.ui.notify("last-reply-to-vim requires interactive mode", "error");
		return;
	}

	if ("waitForIdle" in ctx && typeof ctx.waitForIdle === "function") {
		await ctx.waitForIdle();
	} else if (!ctx.isIdle()) {
		ctx.ui.notify("Wait for the agent to finish, then try again.", "warning");
		return;
	}

	const { text, incomplete } = findLastAssistantReply(ctx);
	if (!text) {
		ctx.ui.notify("No assistant reply found on the current branch", "warning");
		return;
	}

	if (options?.openInEditor) {
		const result = openInExternalEditor(text);
		if (!result.ok) {
			ctx.ui.notify(result.error, "error");
			return;
		}

		ctx.ui.setEditorText(result.text);
		ctx.ui.notify(
			incomplete
				? `Opened the latest assistant reply in your external editor. It ended with stopReason=${incomplete}.`
				: "Opened the last assistant reply in your external editor.",
			incomplete ? "warning" : "info",
		);
		return;
	}

	ctx.ui.setEditorText(text);

	if (incomplete) {
		ctx.ui.notify(
			`Loaded the latest assistant reply into the editor. It ended with stopReason=${incomplete}. Press Ctrl+G to open it in $VISUAL/$EDITOR as markdown.`,
			"warning",
		);
		return;
	}

	ctx.ui.notify(
		"Loaded the last assistant reply into the editor. Press Ctrl+G to open it in $VISUAL/$EDITOR as markdown.",
		"info",
	);
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("last-reply", {
		description: "Load the last assistant reply into the OMP editor so you can open it in vim with Ctrl+G",
		handler: async (_args, ctx) => {
			await loadLastReply(ctx);
		},
	});

	pi.registerShortcut("alt+g", {
		description: "Open the last assistant reply in your external editor",
		handler: async (ctx) => {
			await loadLastReply(ctx, { openInEditor: true });
		},
	});
}
