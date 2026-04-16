import { getMarkdownTheme, keyHint } from "@mariozechner/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@mariozechner/pi-tui";
import type { AgentToolResult, ToolDefinition, ToolRenderContext, ToolRenderResultOptions } from "@mariozechner/pi-coding-agent";
import type { Static, TSchema } from "@sinclair/typebox";
import type { SubagentToolDetails } from "./types";
import { summarizeArgs } from "./parse";

function statusIcon(status: string) {
	if (status === "completed") return "✓";
	if (status === "failed" || status === "aborted") return "✗";
	if (status === "thinking") return "⋯";
	return "⏳";
}

function statusColor(status: string) {
	if (status === "completed") return "success";
	if (status === "failed" || status === "aborted") return "error";
	if (status === "thinking") return "accent";
	return "warning";
}

function asText(content: AgentToolResult<SubagentToolDetails>["content"] | undefined) {
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("")
		.trim();
}

function getTaskPreview(task: string) {
	const preview = summarizeArgs(task);
	return preview || "(empty task)";
}

function renderActionLines(actions: string[], theme: any, dim = false) {
	const color = dim ? "dim" : "muted";
	return actions.map((action) => new Text(theme.fg(color, `→ ${action}`), 0, 0));
}

function buildCollapsedFinalPreview(details: SubagentToolDetails | undefined, contentText: string, maxLines = 8) {
	const preferred = details?.summary?.trim()
		? `## Summary\n${details.summary.trim()}`
		: details?.error?.trim()
			? `## Error\n${details.error.trim()}`
			: contentText.trim();
	if (!preferred) return "";
	const lines = preferred.split("\n");
	const preview = lines.slice(0, maxLines).join("\n").trim();
	return lines.length > maxLines ? `${preview}\n\n…` : preview;
}

export function attachSubagentToolRenderer<TParams extends TSchema>(
	tool: ToolDefinition<TParams, SubagentToolDetails>,
): ToolDefinition<TParams, SubagentToolDetails> {
	tool.renderCall = (args: Static<TParams>, theme: any, _context: ToolRenderContext) => {
		const profile = typeof (args as { profile?: unknown }).profile === "string" ? String((args as { profile?: unknown }).profile) : "subagent";
		const task = typeof (args as { task?: unknown }).task === "string" ? (args as { task?: string }).task ?? "" : "";
		const text = `${theme.fg("toolTitle", theme.bold("subagent"))}${theme.fg("muted", ` [${profile}] `)}${theme.fg("dim", getTaskPreview(task))}`;
		return new Text(text, 0, 0);
	};

	tool.renderResult = (
		result: AgentToolResult<SubagentToolDetails>,
		options: ToolRenderResultOptions,
		theme,
		_context: ToolRenderContext,
	) => {
		const details = result.details;
		const status = details?.status ?? (options.isPartial ? "running" : result.isError ? "failed" : "completed");
		const mdTheme = getMarkdownTheme();
		const container = new Container();
		const header = `${theme.fg(statusColor(status), `${statusIcon(status)} `)}${theme.fg("toolTitle", theme.bold("subagent"))}${details?.profile ? theme.fg("muted", ` [${details.profile}]`) : ""}`;
		container.addChild(new Text(header, 0, 0));

		const meta: string[] = [];
		if (details?.model) meta.push(details.model);
		if (details?.thinking) meta.push(`thinking=${details.thinking}`);
		if (details?.cwd) meta.push(details.cwd);
		if (meta.length > 0) {
			container.addChild(new Text(theme.fg("dim", meta.join(" • ")), 0, 0));
		}

		const contentText = asText(result.content);
		const actions = (details?.lastActions?.length ? details.lastActions : details?.actions ?? []).slice(-5);
		const expanded = options.expanded;
		const partial = options.isPartial;

		if (!expanded) {
			container.addChild(new Spacer(1));
			if (partial) {
				for (const line of renderActionLines(actions, theme)) container.addChild(line);
				if (details?.preview) container.addChild(new Text(theme.fg("dim", details.preview), 0, 0));
			} else {
				const preview = buildCollapsedFinalPreview(details, contentText);
				if (preview) container.addChild(new Markdown(preview, 0, 0, mdTheme));
			}
			container.addChild(new Text(theme.fg("muted", `(${keyHint("app.tools.expand", "to expand")})`), 0, 0));
			return container;
		}

		container.addChild(new Spacer(1));
		container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
		container.addChild(new Text(theme.fg("dim", details?.task ?? "(unknown task)"), 0, 0));

		container.addChild(new Spacer(1));
		container.addChild(new Text(theme.fg("muted", "─── Actions ───"), 0, 0));
		if (actions.length === 0 && !(details?.actions?.length)) {
			container.addChild(new Text(theme.fg("dim", "(no actions recorded)"), 0, 0));
		} else {
			for (const line of renderActionLines((details?.actions ?? actions).slice(-20), theme)) container.addChild(line);
		}

		if (details?.preview && partial) {
			container.addChild(new Spacer(1));
			container.addChild(new Text(theme.fg("muted", "─── Current Preview ───"), 0, 0));
			container.addChild(new Text(theme.fg("dim", details.preview), 0, 0));
		}

		container.addChild(new Spacer(1));
		container.addChild(new Text(theme.fg("muted", partial ? "─── Partial Output ───" : "─── Output ───"), 0, 0));
		if (contentText) {
			container.addChild(new Markdown(contentText, 0, 0, mdTheme));
		} else {
			container.addChild(new Text(theme.fg("dim", partial ? "(still running)" : "(no output)"), 0, 0));
		}

		if (details?.filesChanged?.length) {
			container.addChild(new Spacer(1));
			container.addChild(new Text(theme.fg("muted", "─── Files Changed ───"), 0, 0));
			for (const file of details.filesChanged) container.addChild(new Text(theme.fg("dim", `- ${file}`), 0, 0));
		}

		return container;
	};

	return tool;
}
