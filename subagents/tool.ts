import { StringEnum, Type } from "@mariozechner/pi-ai";
import { defineTool, type AgentToolResult, type AgentToolUpdateCallback, type ExtensionAPI, type ExtensionContext } from "@mariozechner/pi-coding-agent";
import type { Static } from "@sinclair/typebox";
import { loadSubagentsConfig, type ProfileName } from "./config";
import { isSubagentChildProcess } from "./child-env";
import { parseSubagentFinalOutput } from "./parse";
import { attachSubagentToolRenderer } from "./render";
import { runSubagent } from "./runner";
import type { SubagentProgressSnapshot, SubagentToolDetails } from "./types";

const ProfileSchema = StringEnum(["light", "standard", "deep"] as const, {
	description: "How much effort/thoroughness the child should use.",
});

const SubagentParams = Type.Object({
	profile: ProfileSchema,
	task: Type.String({ description: "Task to delegate to the isolated child pi process." }),
});

type SubagentParamsType = Static<typeof SubagentParams>;

const NESTED_SUBAGENT_ERROR =
	"Nested subagent invocation is not allowed in v1. This process is already running as a child subagent, so the subagent tool cannot be used here.";

function buildDetails(
	ctx: ExtensionContext,
	params: SubagentParamsType,
	profileConfig: { model: string; thinking: string },
	snapshot: SubagentProgressSnapshot,
): SubagentToolDetails {
	return {
		profile: params.profile,
		model: profileConfig.model,
		thinking: profileConfig.thinking as SubagentToolDetails["thinking"],
		cwd: ctx.cwd,
		task: params.task,
		status: snapshot.status,
		filesChanged: [],
		lastActions: snapshot.actions.slice(-5),
		actions: [...snapshot.actions],
		preview: snapshot.preview,
		structured: false,
	};
}

function buildPartialResult(
	ctx: ExtensionContext,
	params: SubagentParamsType,
	profileConfig: { model: string; thinking: string },
	snapshot: SubagentProgressSnapshot,
): AgentToolResult<SubagentToolDetails> {
	return {
		content: [{ type: "text", text: snapshot.preview || snapshot.actions.slice(-1)[0] || "Running subagent..." }],
		details: buildDetails(ctx, params, profileConfig, snapshot),
	};
}

function buildFailureResult(
	ctx: ExtensionContext,
	params: SubagentParamsType,
	profileConfig: { model: string; thinking: string },
	signal: AbortSignal | undefined,
	error: unknown,
	lastSnapshot: SubagentProgressSnapshot,
): AgentToolResult<SubagentToolDetails> {
	const message = error instanceof Error ? error.message : String(error);
	const status = signal?.aborted || ctx.signal?.aborted ? "aborted" : "failed";
	const parsed = parseSubagentFinalOutput(message, status);
	const actions = lastSnapshot.actions.slice(-5);
	parsed.lastActions = parsed.lastActions.length > 0 ? parsed.lastActions : actions;

	return {
		content: [{ type: "text", text: parsed.content }],
		details: {
			profile: params.profile,
			model: profileConfig.model,
			thinking: profileConfig.thinking as SubagentToolDetails["thinking"],
			cwd: ctx.cwd,
			task: params.task,
			status,
			filesChanged: [],
			lastActions: parsed.lastActions,
			actions: [...lastSnapshot.actions],
			preview: parsed.error,
			error: parsed.error,
			notes: parsed.notes,
			structured: parsed.structured,
			rawOutput: parsed.rawOutput,
		},
		isError: true,
	};
}

export async function executeSubagentToolCall(
	params: SubagentParamsType,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<SubagentToolDetails> | undefined,
	ctx: ExtensionContext,
): Promise<AgentToolResult<SubagentToolDetails>> {
	if (isSubagentChildProcess()) {
		return {
			content: [{ type: "text", text: NESTED_SUBAGENT_ERROR }],
			details: {
				profile: params.profile,
				model: "n/a",
				thinking: "off",
				cwd: ctx.cwd,
				task: params.task,
				status: "failed",
				filesChanged: [],
				lastActions: [NESTED_SUBAGENT_ERROR],
				actions: [NESTED_SUBAGENT_ERROR],
				preview: NESTED_SUBAGENT_ERROR,
				error: NESTED_SUBAGENT_ERROR,
				structured: false,
			},
			isError: true,
		};
	}

	const config = loadSubagentsConfig(ctx.cwd);
	const profile = config.profiles[params.profile as ProfileName];
	let lastSnapshot: SubagentProgressSnapshot = {
		status: "starting",
		actions: [`starting ${params.profile} subagent in ${ctx.cwd}`],
		preview: `delegating task: ${params.task}`,
	};

	const emit = (snapshot: SubagentProgressSnapshot) => {
		lastSnapshot = snapshot;
		onUpdate?.(buildPartialResult(ctx, params, profile, snapshot));
	};

	try {
		emit(lastSnapshot);
		const result = await runSubagent(ctx, params.profile, profile, params.task, config.disabledExtensions, emit);
		return {
			content: [{ type: "text", text: result.parsed.content }],
			details: {
				profile: result.profile,
				model: result.model,
				thinking: result.thinking,
				cwd: result.cwd,
				task: result.task,
				status: result.status,
				filesChanged: result.parsed.filesChanged,
				lastActions: result.parsed.lastActions,
				actions: result.progress.actions,
				preview: result.progress.preview,
				summary: result.parsed.summary,
				error: result.parsed.error,
				notes: result.parsed.notes,
				structured: result.parsed.structured,
				rawOutput: result.parsed.rawOutput,
				exitCode: result.exitCode,
				killed: result.killed,
			},
			isError: result.status !== "completed",
		};
	} catch (error) {
		return buildFailureResult(ctx, params, profile, signal, error, lastSnapshot);
	}
}

export function registerSubagentTool(pi: ExtensionAPI) {
	const tool = attachSubagentToolRenderer(
		defineTool({
			name: "subagent",
			label: "Subagent",
			description:
				"Delegate a task to an isolated child pi process. Use sparingly as an escalation path. profile selects effort/thoroughness: light for quick/local work, standard for normal tasks, deep for harder or riskier work.",
			promptSnippet: "subagent(profile, task): delegate a task to an isolated child Pi process. Use sparingly.",
			promptGuidelines: [
				"Use subagent only when delegation is worthwhile; do not default to it.",
				"Choose light for quick/local work, standard for typical implementation, deep for complex debugging or riskier multi-file work.",
			],
			parameters: SubagentParams,
			async execute(
				_toolCallId: string,
				params: SubagentParamsType,
				signal: AbortSignal | undefined,
				onUpdate: AgentToolUpdateCallback<SubagentToolDetails> | undefined,
				ctx: ExtensionContext,
			) {
				return executeSubagentToolCall(params, signal, onUpdate, ctx);
			},
		}),
	);

	pi.registerTool(tool);
}
