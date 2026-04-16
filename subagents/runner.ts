import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import type { ProfileConfig, ProfileName, ThinkingLevel } from "./config";
import { buildSubagentSystemPrompt } from "./prompt";

export type SubagentRunStatus = "completed" | "failed" | "aborted";

export type SubagentRunResult = {
	profile: ProfileName;
	model: string;
	thinking: ThinkingLevel;
	cwd: string;
	task: string;
	status: SubagentRunStatus;
	exitCode: number;
	killed: boolean;
	stdout: string;
	stderr: string;
	output: string;
};

function parseModelSpec(model: string) {
	const slashIndex = model.indexOf("/");
	if (slashIndex <= 0 || slashIndex === model.length - 1) {
		throw new Error(`Invalid subagents model string "${model}". Expected the exact pi model format <provider>/<model>.`);
	}

	return {
		provider: model.slice(0, slashIndex),
		modelId: model.slice(slashIndex + 1),
	};
}

function extractAssistantText(stdout: string) {
	let latest = "";

	for (const line of stdout.split(/\r?\n/)) {
		if (!line.trim()) continue;

		let event: any;
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}

		if (event?.type !== "message_end" || event?.message?.role !== "assistant") continue;

		const content = event.message.content;
		if (typeof content === "string") {
			latest = content;
			continue;
		}

		if (Array.isArray(content)) {
			latest = content
				.filter((part) => part && typeof part === "object" && part.type === "text" && typeof part.text === "string")
				.map((part) => part.text)
				.join("");
		}
	}

	return latest.trim();
}

export async function runSubagent(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	profileName: ProfileName,
	profile: ProfileConfig,
	task: string,
): Promise<SubagentRunResult> {
	const { provider, modelId } = parseModelSpec(profile.model);
	const model = ctx.modelRegistry.find(provider, modelId);

	if (!model) {
		throw new Error(`Subagent profile "${profileName}" references an unknown model: ${profile.model}`);
	}

	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	if (!auth.ok) {
		throw new Error(`Subagent profile "${profileName}" cannot authenticate model ${profile.model}: ${auth.error}`);
	}

	const result = await pi.exec(
		"pi",
		[
			"--mode",
			"json",
			"-p",
			"--no-session",
			"--model",
			profile.model,
			"--thinking",
			profile.thinking,
			"--append-system-prompt",
			buildSubagentSystemPrompt(profileName, ctx.cwd),
			task,
		],
		{
			cwd: ctx.cwd,
			signal: ctx.signal,
		},
	);

	const output = extractAssistantText(result.stdout) || result.stdout.trim() || result.stderr.trim();
	const aborted = result.killed || ctx.signal?.aborted || false;
	const status: SubagentRunStatus = aborted ? "aborted" : result.code === 0 ? "completed" : "failed";

	return {
		profile: profileName,
		model: profile.model,
		thinking: profile.thinking,
		cwd: ctx.cwd,
		task,
		status,
		exitCode: result.code,
		killed: result.killed,
		stdout: result.stdout,
		stderr: result.stderr,
		output,
	};
}
