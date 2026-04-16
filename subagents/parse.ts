import type { ParsedSubagentOutput, SubagentProgressSnapshot } from "./types";
import type { SubagentRunStatus } from "./runner";

function stripMarkdown(text: string) {
	return text.replace(/\r/g, "").trim();
}

function extractTextContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";

	return content
		.filter((part): part is { type: "text"; text: string } => Boolean(part) && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string")
		.map((part) => part.text)
		.join("");
}

function findHeadingSpan(text: string, heading: string) {
	const headingPattern = new RegExp(`^#{1,6}\\s+${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "im");
	const match = headingPattern.exec(text);
	if (!match || match.index === undefined) return undefined;

	const afterHeading = text.slice(match.index + match[0].length);
	const nextHeadingMatch = /^#{1,6}\s+.+$/m.exec(afterHeading);
	const section = nextHeadingMatch ? afterHeading.slice(0, nextHeadingMatch.index) : afterHeading;
	return stripMarkdown(section);
}

function extractListItems(sectionText: string): string[] {
	const lines = sectionText.split(/\n+/);
	const items: string[] = [];

	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const bullet = trimmed.match(/^[-*•]\s+(.*)$/);
		if (!bullet) continue;
		const value = bullet[1].trim();
		if (!value) continue;
		const fileMatch = value.match(/^(.+?)\s+-\s+(.+)$/);
		items.push((fileMatch?.[1] ?? value).trim());
	}

	return items;
}

function previewText(text: string, maxLength = 120, options?: { fromEnd?: boolean }) {
	const compact = text.replace(/\s+/g, " ").trim();
	if (compact.length <= maxLength) return compact;
	if (options?.fromEnd) {
		return `…${compact.slice(-(maxLength - 1))}`;
	}
	return `${compact.slice(0, maxLength - 1)}…`;
}

function extractPreviewText(value: unknown): string | undefined {
	if (!value || typeof value !== "object") return undefined;

	const record = value as Record<string, unknown>;
	const contentText = extractTextContent(record.content);
	if (contentText) return contentText;

	for (const candidate of [record.output, record.stdout, record.stderr, record.diff, record.summary]) {
		if (typeof candidate === "string" && candidate.trim()) return candidate;
	}

	return undefined;
}

function buildSuccessMarkdown(summary: string, filesChanged: string[], notes?: string) {
	let text = `## Summary\n${summary.trim()}`;
	if (filesChanged.length > 0) {
		text += `\n\n## Files Changed\n${filesChanged.map((file) => `- ${file}`).join("\n")}`;
	}
	if (notes) {
		text += `\n\n## Notes\n${notes.trim()}`;
	}
	return text.trim();
}

function buildFailureMarkdown(error: string, lastActions: string[], notes?: string) {
	let text = `## Error\n${error.trim()}`;
	if (lastActions.length > 0) {
		text += `\n\n## Last Actions\n${lastActions.map((line) => `- ${line}`).join("\n")}`;
	}
	if (notes) {
		text += `\n\n## Notes\n${notes.trim()}`;
	}
	return text.trim();
}

function splitSectionLines(sectionText: string) {
	return sectionText
		.split(/\n+/)
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => line.replace(/^[-*•]\s+/, ""));
}

export function parseSubagentFinalOutput(rawOutput: string, status: SubagentRunStatus): ParsedSubagentOutput {
	const normalized = stripMarkdown(rawOutput);
	const summary = findHeadingSpan(normalized, "Summary");
	const filesChangedSection = findHeadingSpan(normalized, "Files Changed");
	const notes = findHeadingSpan(normalized, "Notes");
	const error = findHeadingSpan(normalized, "Error");
	const lastActionsSection = findHeadingSpan(normalized, "Last Actions");

	const hasStructuredSuccess = Boolean(summary || filesChangedSection || notes) && status === "completed";
	const hasStructuredFailure = Boolean(error || lastActionsSection || notes) && status !== "completed";

	if (hasStructuredSuccess) {
		const filesChanged = filesChangedSection ? extractListItems(filesChangedSection) : [];
		const finalSummary = summary ?? (normalized || "Subagent completed successfully.");
		const content = buildSuccessMarkdown(finalSummary, filesChanged, notes);
		return {
			status,
			rawOutput: normalized,
			content,
			summary: finalSummary,
			lastActions: [],
			filesChanged,
			notes,
			structured: true,
		};
	}

	if (hasStructuredFailure) {
		const lastActions = lastActionsSection ? splitSectionLines(lastActionsSection) : [];
		const finalError = error ?? (normalized || (status === "aborted" ? "Subagent aborted." : "Subagent failed."));
		const content = buildFailureMarkdown(finalError, lastActions, notes);
		return {
			status,
			rawOutput: normalized,
			content,
			error: finalError,
			lastActions,
			filesChanged: [],
			notes,
			structured: true,
		};
	}

	if (status === "completed") {
		const content = normalized || "Subagent completed successfully.";
		return {
			status,
			rawOutput: normalized,
			content,
			summary: content,
			lastActions: [],
			filesChanged: [],
			structured: false,
		};
	}

	const errorText = normalized || (status === "aborted" ? "Subagent aborted." : "Subagent failed.");
	const content = buildFailureMarkdown(errorText, []);
	return {
		status,
		rawOutput: normalized,
		content,
		error: errorText,
		lastActions: [],
		filesChanged: [],
		structured: false,
	};
}

export function extractSubagentText(content: unknown): string {
	return extractTextContent(content).trim();
}

export function formatSubagentProgress(snapshot: SubagentProgressSnapshot, profileLabel: string, cwd: string) {
	const actions = snapshot.actions.slice(-3);
	const lines = [`Subagent ${profileLabel} — ${snapshot.status}`];
	lines.push(cwd);
	for (const action of actions) {
		lines.push(action);
	}
	if (snapshot.preview) {
		lines.push(snapshot.preview);
	}
	return lines.join("\n");
}

export function summarizeArgs(args: unknown, options?: { fromEnd?: boolean }): string {
	if (args === undefined || args === null) return "";
	if (typeof args === "string") return previewText(args, 80, options);

	const previewTextValue = extractPreviewText(args);
	if (previewTextValue) return previewText(previewTextValue, 80, options);

	try {
		return previewText(JSON.stringify(args), 80, options);
	} catch {
		return "";
	}
}

export function formatActionLine(prefix: string, toolName: string, args: unknown, extra?: string) {
	const summary = summarizeArgs(args);
	const parts = [prefix, toolName];
	if (summary) parts.push(summary);
	if (extra) parts.push(extra);
	return parts.join(" ");
}
