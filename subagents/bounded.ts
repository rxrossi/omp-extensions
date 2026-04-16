export const MAX_STDIO_CAPTURE_CHARS = 256 * 1024;
export const MAX_ASSISTANT_OUTPUT_CHARS = 256 * 1024;
export const MAX_ASSISTANT_PREVIEW_CHARS = 4 * 1024;
export const MAX_ACTION_HISTORY = 200;

export type LimitedTextCapture = {
	value: string;
	truncated: boolean;
};

export function createLimitedTextCapture(): LimitedTextCapture {
	return { value: "", truncated: false };
}

export function appendLimitedTextFromStart(capture: LimitedTextCapture, chunk: string, maxChars: number): LimitedTextCapture {
	if (!chunk) return capture;
	if (capture.value.length >= maxChars) {
		return { value: capture.value, truncated: true };
	}

	const remaining = maxChars - capture.value.length;
	return {
		value: capture.value + chunk.slice(0, remaining),
		truncated: capture.truncated || chunk.length > remaining,
	};
}

export function appendLimitedTextFromEnd(capture: LimitedTextCapture, chunk: string, maxChars: number): LimitedTextCapture {
	if (!chunk) return capture;
	if (chunk.length >= maxChars) {
		return { value: chunk.slice(-maxChars), truncated: true };
	}

	const nextValue = capture.value + chunk;
	if (nextValue.length <= maxChars) {
		return { value: nextValue, truncated: capture.truncated };
	}

	return { value: nextValue.slice(-maxChars), truncated: true };
}

export function finalizeLimitedText(capture: LimitedTextCapture, label: string, maxChars: number): string {
	if (!capture.truncated) return capture.value;
	return `[${label} truncated to last ${maxChars} chars]\n${capture.value}`;
}

export function pushBounded<T>(list: T[], value: T, maxItems: number) {
	list.push(value);
	if (list.length > maxItems) {
		list.splice(0, list.length - maxItems);
	}
}
