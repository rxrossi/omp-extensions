import { StringEnum, Type } from "@mariozechner/pi-ai";
import { defineTool, type AgentToolResult, type AgentToolUpdateCallback, type ExtensionAPI, type ExtensionContext } from "@mariozechner/pi-coding-agent";
import type { Static } from "@sinclair/typebox";
import { loadSubagentsConfig, type ProfileName } from "./config";
import { isSubagentChildProcess } from "./child-env";
import { parseSubagentFinalOutput } from "./parse";
import { attachParallelSubagentToolRenderer, attachSubagentToolRenderer } from "./render";
import { renderParallelSubagentMarkdown, runParallelSubagents, runSubagent } from "./runner";
import type {
	ParallelProgressSnapshot,
	ParallelSubagentToolDetails,
	SubagentProgressSnapshot,
	SubagentToolDetails,
} from "./types";

const ProfileSchema = StringEnum(["light", "standard", "deep"] as const, {
	description: "How much effort/thoroughness the child should use.",
});

const SubagentParams = Type.Object({
	profile: ProfileSchema,
	task: Type.String({ description: "Task to delegate to the isolated child pi process." }),
});

const ParallelSubagentJobSchema = Type.Object({
	profile: ProfileSchema,
	task: Type.String({ description: "Task to delegate to an isolated child pi process." }),
	label: Type.Optional(Type.String({ description: "Optional short label for this child job." })),
});

const ParallelSubagentParams = Type.Object({
	jobs: Type.Array(ParallelSubagentJobSchema, {
		description: "Independent child jobs to run in parallel.",
		minItems: 1,
	}),
	maxConcurrent: Type.Optional(Type.Number({
		description: "Optional maximum number of child jobs to run at once.",
		minimum: 1,
	})),
});

type SubagentParamsType = Static<typeof SubagentParams>;
type ParallelSubagentParamsType = Static<typeof ParallelSubagentParams>;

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

function buildParallelDetails(ctx: ExtensionContext, snapshot: ParallelProgressSnapshot): ParallelSubagentToolDetails {
	return {
		cwd: ctx.cwd,
		status: snapshot.status,
		queued: snapshot.queued,
		running: snapshot.running,
		completed: snapshot.completed,
		failed: snapshot.failed,
		jobs: snapshot.jobs.map((job) => ({ ...job, filesChanged: [...job.filesChanged], lastActions: [...job.lastActions] })),
		summary: snapshot.summary,
		filesChanged: [...snapshot.filesChanged],
		errors: [...snapshot.errors],
	};
}

function buildParallelPartialResult(ctx: ExtensionContext, snapshot: ParallelProgressSnapshot): AgentToolResult<ParallelSubagentToolDetails> {
	return {
		content: [{ type: "text", text: snapshot.summary || `Running ${snapshot.running} child job(s)...` }],
		details: buildParallelDetails(ctx, snapshot),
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
				logPath: result.logPath,
				exitCode: result.exitCode,
				killed: result.killed,
			},
			isError: result.status !== "completed",
		};
	} catch (error) {
		return buildFailureResult(ctx, params, profile, signal, error, lastSnapshot);
	}
}

export async function executeParallelSubagentToolCall(
	params: ParallelSubagentParamsType,
	_signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<ParallelSubagentToolDetails> | undefined,
	ctx: ExtensionContext,
): Promise<AgentToolResult<ParallelSubagentToolDetails>> {
	if (isSubagentChildProcess()) {
		return {
			content: [{ type: "text", text: NESTED_SUBAGENT_ERROR }],
			details: {
				cwd: ctx.cwd,
				status: "failed",
				queued: 0,
				running: 0,
				completed: 0,
				failed: params.jobs.length,
				jobs: params.jobs.map((job: ParallelSubagentParamsType["jobs"][number], index: number) => ({
					index,
					label: job.label,
					profile: job.profile,
					task: job.task,
					status: "failed",
					preview: NESTED_SUBAGENT_ERROR,
					error: NESTED_SUBAGENT_ERROR,
					filesChanged: [],
					lastActions: [NESTED_SUBAGENT_ERROR],
				})),
				summary: NESTED_SUBAGENT_ERROR,
				filesChanged: [],
				errors: params.jobs.map((job: ParallelSubagentParamsType["jobs"][number], index: number) => ({ index, label: job.label, profile: job.profile, error: NESTED_SUBAGENT_ERROR })),
			},
			isError: true,
		};
	}

	const config = loadSubagentsConfig(ctx.cwd);
	const emit = (snapshot: ParallelProgressSnapshot) => {
		onUpdate?.(buildParallelPartialResult(ctx, snapshot));
	};

	const result = await runParallelSubagents(ctx, params.jobs, config.profiles, config.disabledExtensions, params.maxConcurrent, emit);
	return {
		content: [{ type: "text", text: renderParallelSubagentMarkdown(result) }],
		details: {
			cwd: result.cwd,
			status: result.status,
			queued: result.progress.queued,
			running: result.progress.running,
			completed: result.progress.completed,
			failed: result.progress.failed,
			jobs: result.progress.jobs,
			summary: result.summary,
			filesChanged: result.filesChanged,
			errors: result.errors,
		},
		isError: result.status === "failed",
	};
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

	const parallelTool = attachParallelSubagentToolRenderer(
		defineTool({
			name: "subagents_parallel",
			label: "Subagents Parallel",
			description:
				"Run multiple isolated child pi subagents in parallel. Use when the delegated jobs are independent and can safely share the same working directory.",
			promptSnippet: "subagents_parallel(jobs, maxConcurrent?): run multiple isolated child Pi subagents in parallel and aggregate the results.",
			promptGuidelines: [
				"Use subagents_parallel only for independent delegated jobs.",
				"Successful child jobs should still be useful even if another child fails.",
				"Parallel child jobs share the same cwd; avoid overlapping writes unless you are intentionally taking that risk.",
			],
			parameters: ParallelSubagentParams,
			async execute(
				_toolCallId: string,
				params: ParallelSubagentParamsType,
				signal: AbortSignal | undefined,
				onUpdate: AgentToolUpdateCallback<ParallelSubagentToolDetails> | undefined,
				ctx: ExtensionContext,
			) {
				return executeParallelSubagentToolCall(params, signal, onUpdate, ctx);
			},
		}),
	);

	pi.registerTool(tool);
	pi.registerTool(parallelTool);
}
