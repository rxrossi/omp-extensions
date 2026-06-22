import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionContext } from "@mariozechner/pi-coding-agent";
import type { ProfileConfig, ProfileName, ThinkingLevel } from "./config";
import { createSubagentRunDir, discoverSubagentLogFile, registerRecentSubagentLog } from "./logs";
import { buildChildExtensionArgs, buildSubagentChildEnvironment } from "./child-env";
import {
	appendLimitedTextFromEnd,
	appendLimitedTextFromStart,
	createLimitedTextCapture,
	finalizeLimitedText,
	MAX_ACTION_HISTORY,
	MAX_ASSISTANT_OUTPUT_CHARS,
	MAX_ASSISTANT_PREVIEW_CHARS,
	MAX_STDIO_CAPTURE_CHARS,
	pushBounded,
} from "./bounded";
import { buildSubagentSystemPrompt } from "./prompt";
import { extractSubagentText, formatActionLine, parseSubagentFinalOutput, summarizeArgs } from "./parse";
import type {
	ParallelProgressJobSnapshot,
	ParallelProgressSnapshot,
	ParallelSubagentError,
	ParallelSubagentJob,
	ParallelSubagentJobResult,
	ParallelSubagentRunResult,
	ParallelSubagentRunStatus,
	ParsedSubagentOutput,
	SubagentProgressSnapshot,
} from "./types";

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
	logPath?: string;
	parsed: ParsedSubagentOutput;
	progress: SubagentProgressSnapshot;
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

function getPiInvocation(args: string[]) {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

function createProgressState(profileName: ProfileName, cwd: string): SubagentProgressSnapshot {
	return {
		status: "starting",
		actions: [formatActionLine("starting", `${profileName} subagent`, cwd)],
		preview: `preparing ${profileName} subagent`,
	};
}

function updateProgress(state: SubagentProgressSnapshot, callback: ((snapshot: SubagentProgressSnapshot) => void) | undefined, mutator: (snapshot: SubagentProgressSnapshot) => void) {
	mutator(state);
	state.actions = state.actions.slice(-20);
	callback?.({ ...state, actions: [...state.actions] });
}

function parseJsonLine(line: string): any {
	try {
		return JSON.parse(line);
	} catch {
		return undefined;
	}
}

function extractAssistantMessageText(message: unknown): string {
	return extractSubagentText((message as { content?: unknown })?.content);
}

async function spawnSubagentProcessDirect(args: string[], cwd: string, signal: AbortSignal | undefined, onEvent: (event: any) => void, env: NodeJS.ProcessEnv) {
	return await new Promise<{
		stdout: string;
		stderr: string;
		code: number;
		killed: boolean;
	}>((resolve, reject) => {
		const invocation = getPiInvocation(args);
		const proc = spawn(invocation.command, invocation.args, {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			shell: false,
			env,
		});

		let stdout = createLimitedTextCapture();
		let stderr = createLimitedTextCapture();
		let killed = false;
		let stdoutBuffer = "";
		let settled = false;
		let abortTimer: NodeJS.Timeout | undefined;

		const settle = (result: { stdout: string; stderr: string; code: number; killed: boolean }) => {
			if (settled) return;
			settled = true;
			if (abortTimer) clearTimeout(abortTimer);
			resolve(result);
		};

		const fail = (error: Error) => {
			if (settled) return;
			settled = true;
			if (abortTimer) clearTimeout(abortTimer);
			reject(error);
		};

		const stop = () => {
			if (killed) return;
			killed = true;
			proc.kill("SIGTERM");
			abortTimer = setTimeout(() => {
				if (!proc.killed) proc.kill("SIGKILL");
			}, 5000);
		};

		if (signal) {
			if (signal.aborted) stop();
			else signal.addEventListener("abort", stop, { once: true });
		}

		proc.stdout?.on("data", (chunk: Buffer | string) => {
			const text = chunk.toString();
			stdout = appendLimitedTextFromEnd(stdout, text, MAX_STDIO_CAPTURE_CHARS);
			stdoutBuffer += text;
			let newlineIndex = stdoutBuffer.indexOf("\n");
			while (newlineIndex >= 0) {
				const line = stdoutBuffer.slice(0, newlineIndex).trim();
				stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
				if (line) {
					const event = parseJsonLine(line);
					if (event) {
						onEvent(event);
					}
				}
				newlineIndex = stdoutBuffer.indexOf("\n");
			}
		});

		proc.stderr?.on("data", (chunk: Buffer | string) => {
			const text = chunk.toString();
			stderr = appendLimitedTextFromEnd(stderr, text, MAX_STDIO_CAPTURE_CHARS);
		});

		proc.on("error", (error: Error) => {
			if (signal) signal.removeEventListener("abort", stop);
			fail(error instanceof Error ? error : new Error(String(error)));
		});

		proc.on("close", (code: number | null) => {
			if (signal) signal.removeEventListener("abort", stop);
			if (stdoutBuffer.trim()) {
				const line = stdoutBuffer.trim();
				const event = parseJsonLine(line);
				if (event) {
					onEvent(event);
				}
			}
			settle({
				stdout: finalizeLimitedText(stdout, "stdout", MAX_STDIO_CAPTURE_CHARS),
				stderr: finalizeLimitedText(stderr, "stderr", MAX_STDIO_CAPTURE_CHARS),
				code: code ?? 0,
				killed,
			});
		});
	});
}

async function spawnSubagentProcess(args: string[], cwd: string, signal: AbortSignal | undefined, onEvent: (event: any) => void, env: NodeJS.ProcessEnv) {
	return await spawnSubagentProcessDirect(args, cwd, signal, onEvent, env);
}

export async function runSubagent(
	ctx: ExtensionContext,
	profileName: ProfileName,
	profile: ProfileConfig,
	task: string,
	disabledExtensions: string[],
	onProgress?: (snapshot: SubagentProgressSnapshot) => void,
	logLabel?: string,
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

	const progress = createProgressState(profileName, ctx.cwd);
	const runDir = await createSubagentRunDir();
	const actionHistory: string[] = [];
	let assistantOutput = createLimitedTextCapture();
	let assistantPreview = createLimitedTextCapture();
	let finalText = "";

	const update = (mutator: (snapshot: SubagentProgressSnapshot) => void) => updateProgress(progress, onProgress, mutator);

	let result: Awaited<ReturnType<typeof spawnSubagentProcess>>;
	try {
		result = await spawnSubagentProcess(
			[
				...(await buildChildExtensionArgs(ctx.cwd, disabledExtensions)),
				"--session-dir",
				runDir,
				"--mode",
				"json",
				"-p",
				"--model",
				profile.model,
				"--thinking",
				profile.thinking,
				"--append-system-prompt",
				buildSubagentSystemPrompt(profileName, ctx.cwd),
				task,
			],
			ctx.cwd,
			ctx.signal,
			(event) => {
			switch (event?.type) {
				case "agent_start":
					update((snapshot) => {
						snapshot.status = "running";
						snapshot.preview = `delegated task in ${ctx.cwd}`;
					});
					break;
				case "tool_execution_start": {
					const toolName = typeof event.toolName === "string" ? event.toolName : "tool";
					pushBounded(actionHistory, formatActionLine("→", toolName, event.args), MAX_ACTION_HISTORY);
					update((snapshot) => {
						snapshot.status = "running";
						snapshot.actions = actionHistory.slice(-20);
						snapshot.preview = `running ${toolName}`;
					});
					break;
				}
				case "tool_execution_update": {
					const toolName = typeof event.toolName === "string" ? event.toolName : "tool";
					const partial = event.partialResult ? summarizeArgs(event.partialResult, { fromEnd: true }) : "";
					pushBounded(actionHistory, formatActionLine("↻", toolName, event.args, partial), MAX_ACTION_HISTORY);
					update((snapshot) => {
						snapshot.status = "running";
						snapshot.actions = actionHistory.slice(-20);
						snapshot.preview = partial || `updating ${toolName}`;
					});
					break;
				}
				case "tool_execution_end": {
					const toolName = typeof event.toolName === "string" ? event.toolName : "tool";
					const resultText = summarizeArgs(event.result, { fromEnd: true });
					const prefix = event.isError ? "✗" : "✓";
					pushBounded(actionHistory, formatActionLine(prefix, toolName, event.args, resultText), MAX_ACTION_HISTORY);
					update((snapshot) => {
						snapshot.status = "running";
						snapshot.actions = actionHistory.slice(-20);
						snapshot.preview = resultText || `finished ${toolName}`;
					});
					break;
				}
				case "message_update": {
					const assistantEvent = event.assistantMessageEvent;
					if (assistantEvent?.type === "text_delta") {
						const delta = typeof assistantEvent.delta === "string" ? assistantEvent.delta : "";
						if (delta) {
							assistantOutput = appendLimitedTextFromStart(assistantOutput, delta, MAX_ASSISTANT_OUTPUT_CHARS);
							assistantPreview = appendLimitedTextFromEnd(assistantPreview, delta, MAX_ASSISTANT_PREVIEW_CHARS);
							update((snapshot) => {
								snapshot.status = "thinking";
								snapshot.preview = `drafting response: ${summarizeArgs(assistantPreview.value)}`;
							});
						}
					}
					break;
				}
				case "message_end": {
					const message = event.message as { role?: string; content?: unknown } | undefined;
					if (message?.role === "assistant") {
						finalText = extractAssistantMessageText(message) || assistantOutput.value;
					}
					break;
				}
				case "agent_end": {
					if (!finalText) {
						const messages = Array.isArray(event.messages) ? event.messages : [];
						for (let i = messages.length - 1; i >= 0; i--) {
							const message = messages[i] as {
								role?: unknown;
								content?: unknown;
							};
							if (message?.role === "assistant") {
								finalText = extractSubagentText(message.content);
								break;
							}
						}
					}
					break;
				}
			}
			},
			buildSubagentChildEnvironment(),
		);
	} catch (error) {
		throw error;
	}

	const aborted = result.killed || ctx.signal?.aborted || false;
	const status: SubagentRunStatus = aborted ? "aborted" : result.code === 0 ? "completed" : "failed";
	const assistantOutputText = assistantOutput.value.trim();
	const finalOutput = finalText.trim() || (status === "completed" ? assistantOutputText || result.stderr.trim() : result.stderr.trim() || assistantOutputText);
	const parsed = parseSubagentFinalOutput(finalOutput, status);
	const lastActions = actionHistory.slice(-5);
	parsed.lastActions = parsed.lastActions.length > 0 ? parsed.lastActions : lastActions;

	const finishedProgress: SubagentProgressSnapshot = {
		status,
		actions: actionHistory.length > 0 ? [...actionHistory] : [...lastActions],
		preview: parsed.summary ?? parsed.error ?? summarizeArgs(finalOutput),
	};

	const logPath = await discoverSubagentLogFile(runDir);
	if (logPath) {
		registerRecentSubagentLog({
			path: logPath,
			id: path.basename(logPath),
			createdAt: new Date().toISOString(),
			profile: profileName,
			cwd: ctx.cwd,
			task,
			label: logLabel,
		});
	}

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
		output: parsed.content,
		logPath,
		parsed,
		progress: finishedProgress,
	};
}

function buildInitialParallelJob(job: ParallelSubagentJob, index: number): ParallelProgressJobSnapshot {
	return {
		index,
		label: job.label,
		profile: job.profile,
		task: job.task,
		status: "queued",
		filesChanged: [],
		lastActions: [],
	};
}

function buildParallelSummary(results: ParallelSubagentJobResult[], errors: ParallelSubagentError[]) {
	const succeeded = results.filter((result) => result.status === "completed");
	const failed = results.length - succeeded.length;
	const parts = [`Completed ${succeeded.length} of ${results.length} subagents successfully.`];
	if (succeeded.length > 0) {
		parts.push(
			`Successful jobs: ${succeeded
				.map((result) => `[${result.label ?? `#${result.index + 1}`}] ${result.summary ?? "completed"}`)
				.join("; ")}`,
		);
	}
	if (failed > 0) {
		parts.push(
			`Failed jobs: ${errors
				.map((error) => `[${error.label ?? `#${error.index + 1}`}] ${error.error}`)
				.join("; ")}`,
		);
	}
	return parts.join(" ");
}

function buildParallelMarkdown(result: ParallelSubagentRunResult) {
	const lines: string[] = ["## Summary", result.summary];
	const succeeded = result.jobs.filter((job) => job.status === "completed");
	const failed = result.jobs.filter((job) => job.status !== "completed");

	if (succeeded.length > 0) {
		lines.push("", "## Successful Results");
		for (const job of succeeded) {
			lines.push(`- [${job.label ?? `#${job.index + 1}`}] (${job.profile}) ${job.summary ?? "Completed successfully."}`);
		}
	}

	if (failed.length > 0) {
		lines.push("", "## Failed Jobs");
		for (const job of failed) {
			lines.push(`- [${job.label ?? `#${job.index + 1}`}] (${job.profile}) ${job.error ?? "Failed."}`);
		}
	}

	if (result.filesChanged.length > 0) {
		lines.push("", "## Files Changed");
		for (const file of result.filesChanged) lines.push(`- ${file}`);
	}

	return lines.join("\n").trim();
}

function deriveParallelStatus(results: ParallelSubagentJobResult[]): ParallelSubagentRunStatus {
	if (results.length === 0) return "failed";
	const succeeded = results.filter((result) => result.status === "completed").length;
	if (succeeded === results.length) return "completed";
	if (succeeded > 0) return "partial_failed";
	return "failed";
}

function buildParallelProgress(jobs: ParallelProgressJobSnapshot[], summary?: string, filesChanged: string[] = [], errors: ParallelSubagentError[] = []): ParallelProgressSnapshot {
	const queued = jobs.filter((job) => job.status === "queued").length;
	const running = jobs.filter((job) => job.status === "running").length;
	const completed = jobs.filter((job) => job.status === "completed").length;
	const failed = jobs.filter((job) => job.status === "failed" || job.status === "aborted").length;
	const finished = completed + failed === jobs.length;
	const status = finished ? (completed === jobs.length ? "completed" : completed > 0 ? "partial_failed" : "failed") : queued === jobs.length ? "starting" : "running";
	return {
		status,
		queued,
		running,
		completed,
		failed,
		jobs: jobs.map((job) => ({ ...job, filesChanged: [...job.filesChanged], lastActions: [...job.lastActions] })),
		summary,
		filesChanged: [...filesChanged],
		errors: [...errors],
	};
}

function dedupeFilesChanged(results: ParallelSubagentJobResult[]) {
	const files = new Set<string>();
	for (const result of results) {
		for (const file of result.filesChanged) files.add(file);
	}
	return [...files];
}

function createJobErrorResult(job: ParallelSubagentJob, index: number, error: unknown, lastSnapshot: SubagentProgressSnapshot): ParallelSubagentJobResult {
	const status: SubagentRunStatus = lastSnapshot.status === "aborted" ? "aborted" : "failed";
	const message = error instanceof Error ? error.message : String(error);
	const parsed = parseSubagentFinalOutput(message, status);
	const lastActions = parsed.lastActions.length > 0 ? parsed.lastActions : lastSnapshot.actions.slice(-5);
	return {
		index,
		label: job.label,
		profile: job.profile,
		task: job.task,
		status,
		summary: parsed.summary,
		error: parsed.error ?? message,
		lastActions,
		filesChanged: [],
		notes: parsed.notes,
		rawOutput: parsed.rawOutput,
		structured: parsed.structured,
	};
}

export async function runParallelSubagents(
	ctx: ExtensionContext,
	jobs: ParallelSubagentJob[],
	profiles: Record<ProfileName, ProfileConfig>,
	disabledExtensions: string[],
	maxConcurrent = Math.min(3, jobs.length),
	onProgress?: (snapshot: ParallelProgressSnapshot) => void,
): Promise<ParallelSubagentRunResult> {
	const concurrency = Math.max(1, Math.min(maxConcurrent || 1, jobs.length));
	const progressJobs = jobs.map(buildInitialParallelJob);
	const results: Array<ParallelSubagentJobResult | undefined> = new Array(jobs.length);
	const errors: ParallelSubagentError[] = [];
	let nextIndex = 0;

	const emit = () => {
		const currentResults = results.filter((result): result is ParallelSubagentJobResult => Boolean(result));
		const filesChanged = dedupeFilesChanged(currentResults.filter((result) => result.status === "completed"));
		const summary = currentResults.length > 0 ? buildParallelSummary(currentResults, errors) : undefined;
		onProgress?.(buildParallelProgress(progressJobs, summary, filesChanged, errors));
	};

	emit();

	const worker = async () => {
		while (true) {
			const index = nextIndex;
			nextIndex++;
			if (index >= jobs.length) return;

			if (ctx.signal?.aborted) return;

			const job = jobs[index];
			let lastSnapshot: SubagentProgressSnapshot = {
				status: "starting",
				actions: [`starting ${job.profile} subagent in ${ctx.cwd}`],
				preview: `delegating task: ${job.task}`,
			};

			progressJobs[index] = {
				...progressJobs[index],
				status: "running",
				preview: lastSnapshot.preview,
				lastActions: [...lastSnapshot.actions.slice(-5)],
			};
			emit();

			try {
				const result = await runSubagent(ctx, job.profile, profiles[job.profile], job.task, disabledExtensions, (snapshot) => {
					lastSnapshot = snapshot;
					progressJobs[index] = {
						...progressJobs[index],
						status: snapshot.status === "completed" || snapshot.status === "failed" || snapshot.status === "aborted" ? snapshot.status : "running",
						preview: snapshot.preview,
						lastActions: [...snapshot.actions.slice(-5)],
					};
					emit();
				}, job.label ?? `#${index + 1}`);

				const jobResult: ParallelSubagentJobResult = {
					index,
					label: job.label,
					profile: result.profile,
					task: result.task,
					status: result.status,
					summary: result.parsed.summary,
					error: result.parsed.error,
					lastActions: result.parsed.lastActions,
					filesChanged: result.parsed.filesChanged,
					notes: result.parsed.notes,
					rawOutput: result.parsed.rawOutput,
					logPath: result.logPath,
					structured: result.parsed.structured,
				};
				results[index] = jobResult;

				progressJobs[index] = {
					...progressJobs[index],
					status: result.status,
					preview: result.progress.preview,
					summary: result.parsed.summary,
					error: result.parsed.error,
					filesChanged: [...result.parsed.filesChanged],
					lastActions: [...result.parsed.lastActions],
					logPath: result.logPath,
				};

				if (result.status !== "completed") {
					errors.push({
						index,
						label: job.label,
						profile: job.profile,
						error: result.parsed.error ?? `${job.label ?? `Job #${index + 1}`} failed.`,
					});
				}
				emit();
			} catch (error) {
				const jobResult = createJobErrorResult(job, index, error, lastSnapshot);
				results[index] = jobResult;
				progressJobs[index] = {
					...progressJobs[index],
					status: jobResult.status,
					preview: jobResult.error,
					summary: jobResult.summary,
					error: jobResult.error,
					filesChanged: [],
					lastActions: [...jobResult.lastActions],
				};
				errors.push({
					index,
					label: job.label,
					profile: job.profile,
					error: jobResult.error ?? `${job.label ?? `Job #${index + 1}`} failed.`,
				});
				emit();
			}
		}
	};

	await Promise.all(Array.from({ length: concurrency }, () => worker()));

	if (ctx.signal?.aborted) {
		for (let i = 0; i < jobs.length; i++) {
			if (results[i]) continue;
			const job = jobs[i];
			results[i] = {
				index: i,
				label: job.label,
				profile: job.profile,
				task: job.task,
				status: "aborted",
				error: "Subagent aborted.",
				lastActions: [],
				filesChanged: [],
				structured: false,
				rawOutput: "Subagent aborted.",
			};
			progressJobs[i] = {
				...progressJobs[i],
				status: "aborted",
				preview: "Subagent aborted.",
				error: "Subagent aborted.",
				filesChanged: [],
				lastActions: [],
			};
			errors.push({ index: i, label: job.label, profile: job.profile, error: "Subagent aborted." });
		}
	}

	const finalizedResults = results.filter((result): result is ParallelSubagentJobResult => Boolean(result));
	const status = deriveParallelStatus(finalizedResults);
	const filesChanged = dedupeFilesChanged(finalizedResults.filter((result) => result.status === "completed"));
	const summary = buildParallelSummary(finalizedResults, errors);
	const progress = buildParallelProgress(progressJobs, summary, filesChanged, errors);

	return {
		status,
		cwd: ctx.cwd,
		jobs: finalizedResults,
		summary,
		filesChanged,
		errors,
		progress: {
			...progress,
			status,
		},
	};
}

export function renderParallelSubagentMarkdown(result: ParallelSubagentRunResult) {
	return buildParallelMarkdown(result);
}
