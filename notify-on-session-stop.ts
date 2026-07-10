import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";

let isFocused = true;
let tmuxContext: {
	inTmux: boolean;
	sessionName?: string;
	windowName?: string;
	paneIndex?: string;
	paneId?: string;
} = {
	inTmux: false,
};

async function playSound(pi: ExtensionAPI) {
	await pi.exec("afplay", ["/System/Library/Sounds/Glass.aiff"]);
}

function escapeAppleScriptString(value: string) {
	return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function updateTmuxContext(status: unknown) {
	if (!status || typeof status !== "object") return;

	const next = status as {
		inTmux?: unknown;
		sessionName?: unknown;
		windowName?: unknown;
		paneIndex?: unknown;
		paneId?: unknown;
	};

	tmuxContext = {
		inTmux: Boolean(next.inTmux),
		sessionName: typeof next.sessionName === "string" ? next.sessionName : undefined,
		windowName: typeof next.windowName === "string" ? next.windowName : undefined,
		paneIndex: typeof next.paneIndex === "string" ? next.paneIndex : undefined,
		paneId: typeof next.paneId === "string" ? next.paneId : undefined,
	};
}

function getNotificationDetails() {
	if (!tmuxContext.inTmux || !tmuxContext.windowName || !tmuxContext.paneIndex || !tmuxContext.sessionName) {
		return {
			title: "OMP",
			body: "Model finished its work",
		};
	}

	return {
		title: `OMP · ${tmuxContext.windowName} · pane ${tmuxContext.paneIndex}`,
		body: tmuxContext.sessionName,
	};
}

async function sendNotification(pi: ExtensionAPI, title: string, body: string) {
	await playSound(pi);
	const script = `display notification "${escapeAppleScriptString(body)}" with title "${escapeAppleScriptString(title)}"`;
	await pi.exec("osascript", ["-e", script]);
}

// Equivalent shell command:
// tmux set-option -w -t "$TMUX_PANE" @dirty 1
async function markTmuxWindowDirty(pi: ExtensionAPI) {
	const target = tmuxContext.paneId || process.env.TMUX_PANE;
	if (!target) return;
	await pi.exec("tmux", ["set-option", "-w", "-t", target, "@dirty", "1"]);
}

export default function (pi: ExtensionAPI) {
	pi.events.on("focus-status:changed", (status) => {
		if (status && typeof status === "object" && "active" in status) {
			isFocused = Boolean((status as { active?: unknown }).active);
		}
	});

	pi.events.on("tmux-status:changed", (status) => {
		updateTmuxContext(status);
	});

	pi.on("session_stop", async () => {
		await markTmuxWindowDirty(pi);
		if (isFocused) return;
		const { title, body } = getNotificationDetails();
		await sendNotification(pi, title, body);
	});
}
