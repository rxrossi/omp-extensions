import assert from "node:assert/strict";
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

export type StressHarnessOptions = {
	stdoutEvents: number;
	stdoutChunkChars: number;
	assistantEvents: number;
	assistantChunkChars: number;
	actions: number;
};

function parsePositiveInt(value: string, flag: string) {
	const parsed = Number.parseInt(value, 10);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		throw new Error(`Invalid ${flag} value: ${value}`);
	}
	return parsed;
}

export function parseStressHarnessArgs(argv: string[]): StressHarnessOptions {
	const options: StressHarnessOptions = {
		stdoutEvents: 5000,
		stdoutChunkChars: 4096,
		assistantEvents: 2000,
		assistantChunkChars: 2048,
		actions: 20000,
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const next = argv[i + 1];
		if (!arg.startsWith("--")) {
			throw new Error(`Unknown positional argument: ${arg}`);
		}
		if (!next) {
			throw new Error(`Missing value for ${arg}`);
		}

		switch (arg) {
			case "--stdout-events":
				options.stdoutEvents = parsePositiveInt(next, arg);
				i++;
				break;
			case "--stdout-chars":
				options.stdoutChunkChars = parsePositiveInt(next, arg);
				i++;
				break;
			case "--assistant-events":
				options.assistantEvents = parsePositiveInt(next, arg);
				i++;
				break;
			case "--assistant-chars":
				options.assistantChunkChars = parsePositiveInt(next, arg);
				i++;
				break;
			case "--actions":
				options.actions = parsePositiveInt(next, arg);
				i++;
				break;
			default:
				throw new Error(`Unknown flag: ${arg}`);
		}
	}

	return options;
}

function formatBytes(value: number) {
	const units = ["B", "KB", "MB", "GB"];
	let size = value;
	let unitIndex = 0;
	while (size >= 1024 && unitIndex < units.length - 1) {
		size /= 1024;
		unitIndex++;
	}
	return `${size.toFixed(size >= 10 || unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}

function makeChunk(prefix: string, size: number) {
	const base = `${prefix} `;
	return base.repeat(Math.ceil(size / base.length)).slice(0, size);
}

export function runStressHarness(options: StressHarnessOptions): string[] {
	const stdoutChunk = `${JSON.stringify({ type: "tool_execution_update", toolName: "bash", partialResult: makeChunk("stdout", options.stdoutChunkChars) })}\n`;
	const stderrChunk = makeChunk("stderr", options.stdoutChunkChars);
	const assistantChunk = makeChunk("assistant", options.assistantChunkChars);
	const actionTemplate = '↻ bash {"command":"printf long-run"}';

	let stdout = createLimitedTextCapture();
	let stderr = createLimitedTextCapture();
	let assistantOutput = createLimitedTextCapture();
	let assistantPreview = createLimitedTextCapture();
	const actionHistory: string[] = [];

	for (let i = 0; i < options.stdoutEvents; i++) {
		stdout = appendLimitedTextFromEnd(stdout, stdoutChunk, MAX_STDIO_CAPTURE_CHARS);
		stderr = appendLimitedTextFromEnd(stderr, stderrChunk, MAX_STDIO_CAPTURE_CHARS);
	}

	for (let i = 0; i < options.assistantEvents; i++) {
		assistantOutput = appendLimitedTextFromStart(assistantOutput, assistantChunk, MAX_ASSISTANT_OUTPUT_CHARS);
		assistantPreview = appendLimitedTextFromEnd(assistantPreview, assistantChunk, MAX_ASSISTANT_PREVIEW_CHARS);
	}

	for (let i = 0; i < options.actions; i++) {
		pushBounded(actionHistory, `${actionTemplate} #${i + 1}`, MAX_ACTION_HISTORY);
	}

	assert.ok(stdout.truncated, "stdout capture should truncate");
	assert.ok(stderr.truncated, "stderr capture should truncate");
	assert.ok(assistantOutput.truncated, "assistant output should truncate");
	assert.ok(assistantPreview.truncated, "assistant preview should truncate");
	assert.equal(stdout.value.length, MAX_STDIO_CAPTURE_CHARS, "stdout tail should stay capped");
	assert.equal(stderr.value.length, MAX_STDIO_CAPTURE_CHARS, "stderr tail should stay capped");
	assert.equal(assistantOutput.value.length, MAX_ASSISTANT_OUTPUT_CHARS, "assistant output should stay capped");
	assert.equal(assistantPreview.value.length, MAX_ASSISTANT_PREVIEW_CHARS, "assistant preview should stay capped");
	assert.equal(actionHistory.length, MAX_ACTION_HISTORY, "action history should stay capped");
	assert.equal(actionHistory[0], `${actionTemplate} #${options.actions - MAX_ACTION_HISTORY + 1}`, "action history should keep the newest entries");
	assert.equal(actionHistory.at(-1), `${actionTemplate} #${options.actions}`, "action history should keep the most recent entry");
	assert.ok(
		finalizeLimitedText(stdout, "stdout", MAX_STDIO_CAPTURE_CHARS).startsWith(`[stdout truncated to last ${MAX_STDIO_CAPTURE_CHARS} chars]`),
		"stdout finalization should include a truncation banner",
	);
	assert.ok(
		finalizeLimitedText(stderr, "stderr", MAX_STDIO_CAPTURE_CHARS).startsWith(`[stderr truncated to last ${MAX_STDIO_CAPTURE_CHARS} chars]`),
		"stderr finalization should include a truncation banner",
	);

	const theoreticalStdout = stdoutChunk.length * options.stdoutEvents;
	const theoreticalStderr = stderrChunk.length * options.stdoutEvents;
	const theoreticalAssistant = assistantChunk.length * options.assistantEvents;
	const memory = process.memoryUsage();

	return [
		"subagents stress harness: PASS",
		`- stdout retained:    ${formatBytes(stdout.value.length)} / theoretical unbounded ${formatBytes(theoreticalStdout)}`,
		`- stderr retained:    ${formatBytes(stderr.value.length)} / theoretical unbounded ${formatBytes(theoreticalStderr)}`,
		`- assistant retained: ${formatBytes(assistantOutput.value.length)} / theoretical unbounded ${formatBytes(theoreticalAssistant)}`,
		`- preview retained:   ${formatBytes(assistantPreview.value.length)}`,
		`- actions retained:   ${actionHistory.length} / ${options.actions}`,
		`- heap used:          ${formatBytes(memory.heapUsed)}`,
	];
}
