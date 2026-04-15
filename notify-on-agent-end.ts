import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";

let isFocused = true;

async function playSound(pi: ExtensionAPI) {
	await pi.exec("afplay", ["/System/Library/Sounds/Glass.aiff"]);
}

function escapeAppleScriptString(value: string) {
	return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

async function sendNotification(pi: ExtensionAPI, title: string, body: string) {
	await playSound(pi);
	const script = `display notification "${escapeAppleScriptString(body)}" with title "${escapeAppleScriptString(title)}"`;
	await pi.exec("osascript", ["-e", script]);
}

export default function (pi: ExtensionAPI) {
	pi.events.on("focus-status:changed", (status) => {
		if (status && typeof status === "object" && "active" in status) {
			isFocused = Boolean((status as { active?: unknown }).active);
		}
	});

	pi.on("agent_end", async () => {
		if (isFocused) return;
		await sendNotification(pi, "Pi", "Model finished its work");
	});
}
