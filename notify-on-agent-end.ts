import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";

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
	pi.on("agent_end", async () => {
		await sendNotification(pi, "Pi", "Model finished its work");
	});
}
