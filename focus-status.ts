import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CustomEditor, type ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";

type UIContext = {
	ui: {
		setStatus(id: string, value: string | undefined): void;
		notify(message: string, level: "info" | "warning" | "error"): void;
		theme: {
			fg(color: string, text: string): string;
		};
	};
};

const execFileAsync = promisify(execFile);

export default function (pi: ExtensionAPI) {
	let removeInputListener: (() => void) | undefined;
	let pollId: ReturnType<typeof setInterval> | undefined;
	let editor: CustomEditor | undefined;
	let currentCtx: UIContext | undefined;
	let currentTui:
		| {
				addInputListener: (listener: (data: string) => { consume?: boolean; data?: string } | undefined) => () => void;
		  }
		| undefined;
	let displayEnabled = false;
	let tmuxWarningShown = false;

	let terminalFocused = true;
	let editorFocused = false;

	function getActive() {
		return terminalFocused && editorFocused;
	}

	function emitFocusStatus() {
		pi.events.emit("focus-status:changed", {
			active: getActive(),
			terminalFocused,
			editorFocused,
		});
	}

	function renderStatus(ctx: UIContext) {
		if (!displayEnabled) {
			ctx.ui.setStatus("focus-status", undefined);
			return;
		}

		ctx.ui.setStatus(
			"focus-status",
			getActive()
				? ctx.ui.theme.fg("success", "● pi editor focused")
				: ctx.ui.theme.fg("dim", "○ focus elsewhere"),
		);
	}

	async function warnIfTmuxFocusEventsDisabled(ctx: UIContext) {
		if (tmuxWarningShown || !process.env.TMUX) return;

		try {
			const { stdout } = await execFileAsync("tmux", ["show-options", "-gv", "focus-events"]);
			if (stdout.trim().toLowerCase() !== "on") {
				tmuxWarningShown = true;
				ctx.ui.notify(
					"Running inside tmux, but tmux focus-events is off. Enable it with: tmux set -g focus-events on",
					"warning",
				);
			}
		} catch {
			// Ignore tmux query failures; focus tracking may still work outside tmux.
		}
	}

	function stopTracking() {
		removeInputListener?.();
		removeInputListener = undefined;

		if (process.stdout.isTTY) {
			process.stdout.write("\x1b[?1004l");
		}
	}

	function startTracking(tui: { addInputListener: (listener: (data: string) => { consume?: boolean; data?: string } | undefined) => () => void }) {
		if (removeInputListener || !process.stdout.isTTY) return;

		// Enable terminal focus in/out reporting.
		// FocusIn  => \x1b[I
		// FocusOut => \x1b[O
		process.stdout.write("\x1b[?1004h");

		removeInputListener = tui.addInputListener((data) => {
			if (data === "\x1b[I") {
				terminalFocused = true;
				emitFocusStatus();
				if (currentCtx) renderStatus(currentCtx);
				return { consume: true };
			}
			if (data === "\x1b[O") {
				terminalFocused = false;
				emitFocusStatus();
				if (currentCtx) renderStatus(currentCtx);
				return { consume: true };
			}
			return undefined;
		});
	}

	pi.on("session_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		currentCtx = ctx as UIContext;
		await warnIfTmuxFocusEventsDisabled(currentCtx);

		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			currentTui = tui;
			editor = new CustomEditor(tui, theme, keybindings);
			editorFocused = editor.focused;
			emitFocusStatus();
			startTracking(tui);
			if (currentCtx) renderStatus(currentCtx);
			return editor;
		});

		// Track whether the main Pi editor is the focused TUI component.
		pollId = setInterval(() => {
			const next = editor?.focused ?? false;
			if (next !== editorFocused) {
				editorFocused = next;
				emitFocusStatus();
				if (currentCtx) renderStatus(currentCtx);
			}
		}, 100);

		emitFocusStatus();
		renderStatus(currentCtx);
	});

	pi.registerCommand("focus", {
		description: "Show or hide focus status: /focus on | off",
		handler: async (args, ctx) => {
			currentCtx = ctx as UIContext;
			const command = args.trim().toLowerCase();

			if (command === "on") {
				displayEnabled = true;
				renderStatus(currentCtx);
				ctx.ui.notify("Focus status display enabled", "info");
				return;
			}

			if (command === "off") {
				displayEnabled = false;
				renderStatus(currentCtx);
				ctx.ui.notify("Focus status display disabled", "info");
				return;
			}

			ctx.ui.notify("Usage: /focus on | off", "warning");
		},
	});

	pi.registerCommand("focus-status", {
		description: "Show whether the Pi editor is currently focused",
		handler: async (_args, ctx) => {
			currentCtx = ctx as UIContext;
			ctx.ui.notify(String(getActive()), "info");
		},
	});

	pi.registerTool({
		name: "get_focus_status",
		label: "Get Focus Status",
		description: "Return whether the Pi editor is currently focused",
		parameters: Type.Object({}),
		async execute() {
			const active = getActive();
			return {
				content: [{ type: "text", text: String(active) }],
				details: {
					active,
					terminalFocused,
					editorFocused,
				},
			};
		},
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		pi.events.emit("focus-status:changed", {
			active: false,
			terminalFocused: false,
			editorFocused: false,
		});
		if (pollId) clearInterval(pollId);
		pollId = undefined;

		stopTracking();

		editor = undefined;
		editorFocused = false;
		tmuxWarningShown = false;
		currentCtx = undefined;
		currentTui = undefined;

		ctx.ui.setStatus("focus-status", undefined);
	});
}
