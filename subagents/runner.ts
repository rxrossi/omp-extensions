import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionContext } from "@mariozechner/pi-coding-agent";
import type { ProfileConfig, ProfileName, ThinkingLevel } from "./config";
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
import type { ParsedSubagentOutput, SubagentProgressSnapshot } from "./types";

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

async function spawnSubagentProcess(args: string[], cwd: string, signal: AbortSignal | undefined, onEvent: (event: any) => void, env: NodeJS.ProcessEnv) {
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
					if (event) onEvent(event);
				}
				newlineIndex = stdoutBuffer.indexOf("\n");
			}
		});

		proc.stderr?.on("data", (chunk: Buffer | string) => {
			stderr = appendLimitedTextFromEnd(stderr, chunk.toString(), MAX_STDIO_CAPTURE_CHARS);
		});

		proc.on("error", (error: Error) => {
			if (signal) signal.removeEventListener("abort", stop);
			fail(error instanceof Error ? error : new Error(String(error)));
		});

		proc.on("close", (code: number | null) => {
			if (signal) signal.removeEventListener("abort", stop);
			if (stdoutBuffer.trim()) {
				const event = parseJsonLine(stdoutBuffer.trim());
				if (event) onEvent(event);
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

export async function runSubagent(
	ctx: ExtensionContext,
	profileName: ProfileName,
	profile: ProfileConfig,
	task: string,
	disabledExtensions: string[],
	onProgress?: (snapshot: SubagentProgressSnapshot) => void,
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
	const actionHistory: string[] = [];
	let assistantOutput = createLimitedTextCapture();
	let assistantPreview = createLimitedTextCapture();
	let finalText = "";

	const update = (mutator: (snapshot: SubagentProgressSnapshot) => void) => updateProgress(progress, onProgress, mutator);

	const result = await spawnSubagentProcess(
		[
			...buildChildExtensionArgs(ctx.cwd, disabledExtensions),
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
		parsed,
		progress: finishedProgress,
	};
}
