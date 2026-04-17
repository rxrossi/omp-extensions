import type { EditorTheme, TUI } from "@mariozechner/pi-tui";
import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type KeybindingsManager,
} from "@mariozechner/pi-coding-agent";
import {
	formatModesConfig,
	loadModesConfig,
	type ModeName,
	type ModesConfig,
	type ModeProfileConfig,
	type ThinkingLevel,
} from "./config";
import { registerModesInitCommand } from "./init";

const MODE_NAMES: ModeName[] = ["light", "standard", "deep"];

type NotifyLevel = "info" | "warning" | "error";

type NotifyContext = {
	hasUI: boolean;
	ui: {
		notify(message: string, level: NotifyLevel): void;
		setStatus(key: string, value: string | undefined): void;
		theme: {
			bold(text: string): string;
			fg(color: string, text: string): string;
		};
		select(title: string, items: string[]): Promise<string | undefined>;
	};
	cwd: string;
	model?: { provider: string; id: string; reasoning?: boolean };
	isIdle(): boolean;
	sessionManager: {
		getEntries(): unknown[];
	};
	modelRegistry: {
		find(provider: string, id: string): { provider: string; id: string; reasoning?: boolean } | undefined;
	};
};

function report(ctx: NotifyContext, message: string, level: NotifyLevel) {
	if (ctx.hasUI) ctx.ui.notify(message, level);
	else if (level === "error") console.error(message);
	else console.log(message);
}

function normalizeModeName(value: string): ModeName | undefined {
	switch (value.trim().toLowerCase()) {
		case "light":
		case "l":
			return "light";
		case "standard":
		case "s":
			return "standard";
		case "deep":
		case "d":
			return "deep";
		default:
			return undefined;
	}
}

function splitModelSpec(modelSpec: string, label: string) {
	const trimmed = modelSpec.trim();
	const slashIndex = trimmed.indexOf("/");
	if (slashIndex <= 0 || slashIndex === trimmed.length - 1) {
		throw new Error(`${label} must use provider/model format. Got ${JSON.stringify(modelSpec)}.`);
	}

	return {
		provider: trimmed.slice(0, slashIndex),
		id: trimmed.slice(slashIndex + 1),
	};
}

function currentModelSpec(ctx: Pick<NotifyContext, "model">) {
	return ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
}

function profileMatchesCurrent(profile: ModeProfileConfig, ctx: NotifyContext, pi: ExtensionAPI) {
	return currentModelSpec(ctx) === profile.model && pi.getThinkingLevel() === profile.thinking;
}

function findMatchingMode(config: ModesConfig, ctx: NotifyContext, pi: ExtensionAPI) {
	const matches = MODE_NAMES.filter((modeName) => profileMatchesCurrent(config.profiles[modeName], ctx, pi));
	return matches.length === 1 ? matches[0] : undefined;
}

function getSavedMode(ctx: Pick<NotifyContext, "sessionManager">) {
	const entries = ctx.sessionManager.getEntries();
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index] as { type?: string; customType?: string; data?: { name?: string } };
		if (entry?.type === "custom" && entry.customType === "modes-state") {
			const saved = entry.data?.name;
			if (saved && MODE_NAMES.includes(saved as ModeName)) return saved as ModeName;
		}
	}
	return undefined;
}

function shouldSilenceStartupError(message: string) {
	return message.startsWith("No modes config found.");
}

class BorderSyncEditor extends CustomEditor {
	constructor(
		tui: TUI,
		theme: EditorTheme,
		keybindings: KeybindingsManager,
		private readonly getThinkingLevel: () => ThinkingLevel,
		private readonly getTheme: () => {
			getThinkingBorderColor(level: ThinkingLevel): (str: string) => string;
			getBashModeBorderColor(): (str: string) => string;
		},
	) {
		super(tui, theme, keybindings);
		this.syncBorderColor();
	}

	override handleInput(data: string): void {
		super.handleInput(data);
		this.syncBorderColor();
	}

	override setText(text: string): void {
		super.setText(text);
		this.syncBorderColor();
	}

	override insertTextAtCursor(text: string): void {
		super.insertTextAtCursor(text);
		this.syncBorderColor();
	}

	syncBorderColor(): void {
		const theme = this.getTheme();
		this.borderColor = this.getText().trimStart().startsWith("!")
			? theme.getBashModeBorderColor()
			: theme.getThinkingBorderColor(this.getThinkingLevel());
		this.tui.requestRender();
	}
}

export default function (pi: ExtensionAPI) {
	let config: ModesConfig | undefined;
	let activeMode: ModeName | undefined;
	let borderSyncEditor: BorderSyncEditor | undefined;

	function syncEditorBorder() {
		borderSyncEditor?.syncBorderColor();
	}

	function syncModeFromCurrentState(ctx: NotifyContext, options?: { fallbackToSaved?: boolean }) {
		if (!config) {
			activeMode = undefined;
			return;
		}

		const matching = findMatchingMode(config, ctx, pi);
		if (matching) {
			activeMode = matching;
			return;
		}

		if (options?.fallbackToSaved) {
			const saved = getSavedMode(ctx);
			if (saved) {
				activeMode = saved;
				return;
			}
		}

		if (activeMode && !profileMatchesCurrent(config.profiles[activeMode], ctx, pi)) {
			activeMode = undefined;
		}
	}

	function updateStatus(ctx: NotifyContext) {
		if (!ctx.hasUI) return;
		syncModeFromCurrentState(ctx);

		if (!config || !activeMode) {
			ctx.ui.setStatus("modes", undefined);
			return;
		}

		const profile = config.profiles[activeMode];
		const label = `${ctx.ui.theme.fg("accent", ctx.ui.theme.bold(`mode:${activeMode}`))} ${ctx.ui.theme.fg("dim", `${profile.model}:${profile.thinking}`)}`;
		ctx.ui.setStatus("modes", label);
	}

	function loadConfig(cwd: string) {
		config = loadModesConfig(cwd);
		return config;
	}

	async function applyMode(modeName: ModeName, ctx: NotifyContext, options?: { notify?: boolean; idleRequired?: boolean }) {
		if (options?.idleRequired !== false && !ctx.isIdle()) {
			throw new Error("Wait until pi is idle before switching modes.");
		}

		const resolvedConfig = loadConfig(ctx.cwd);
		const profile = resolvedConfig.profiles[modeName];
		const modelPath = `profiles.${modeName}.model in ${resolvedConfig.sourcePath}`;
		const { provider, id } = splitModelSpec(profile.model, modelPath);
		const model = ctx.modelRegistry.find(provider, id);

		if (!model) {
			throw new Error(`Mode ${JSON.stringify(modeName)} references unavailable model ${profile.model}. Update ${resolvedConfig.sourcePath} or make that model available in pi.`);
		}

		if (model.reasoning === false && profile.thinking !== "off") {
			throw new Error(
				`Mode ${JSON.stringify(modeName)} sets thinking=${profile.thinking}, but ${profile.model} does not support reasoning. Use thinking=off in ${resolvedConfig.sourcePath}.`,
			);
		}

		const success = await pi.setModel(model);
		if (!success) {
			throw new Error(`Mode ${JSON.stringify(modeName)} cannot use ${profile.model}: no API key or login is available for that model.`);
		}

		pi.setThinkingLevel(profile.thinking);
		activeMode = modeName;
		pi.appendEntry("modes-state", { name: modeName });
		updateStatus(ctx);
		syncEditorBorder();

		if (options?.notify !== false) {
			report(ctx, `Mode ${modeName} → ${profile.model}, thinking=${profile.thinking}`, "info");
		}
	}

	async function showModeSelector(ctx: ExtensionCommandContext | ExtensionContext) {
		if (!ctx.hasUI) {
			throw new Error("/mode without arguments requires interactive mode.");
		}

		const resolvedConfig = loadConfig(ctx.cwd);
		syncModeFromCurrentState(ctx, { fallbackToSaved: true });

		const choices = MODE_NAMES.map((modeName) => {
			const profile = resolvedConfig.profiles[modeName];
			const marker = activeMode === modeName ? "●" : "○";
			return {
				modeName,
				label: `${marker} ${modeName} — ${profile.model} — thinking=${profile.thinking}`,
			};
		});

		const selectedLabel = await ctx.ui.select("Switch mode:", choices.map((choice) => choice.label));
		if (!selectedLabel) return;

		const selected = choices.find((choice) => choice.label === selectedLabel);
		if (!selected) return;
		await applyMode(selected.modeName, ctx);
	}

	async function withModeErrorHandling(ctx: NotifyContext, work: () => Promise<void>) {
		try {
			await work();
		} catch (error) {
			report(ctx, error instanceof Error ? error.message : String(error), "error");
		}
	}

	registerModesInitCommand(pi);

	pi.registerCommand("mode", {
		description: "Switch between light, standard, and deep model/thinking profiles",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			await withModeErrorHandling(ctx, async () => {
				const requested = args.trim();
				if (!requested) {
					await showModeSelector(ctx);
					return;
				}

				const modeName = normalizeModeName(requested);
				if (!modeName) {
					throw new Error(`Unknown mode ${JSON.stringify(requested)}. Use light, standard, or deep.`);
				}

				await applyMode(modeName, ctx);
			});
		},
	});

	pi.registerCommand("m:l", {
		description: "Switch to the light mode profile",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			await withModeErrorHandling(ctx, async () => {
				await applyMode("light", ctx);
			});
		},
	});

	pi.registerCommand("m:s", {
		description: "Switch to the standard mode profile",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			await withModeErrorHandling(ctx, async () => {
				await applyMode("standard", ctx);
			});
		},
	});

	pi.registerCommand("m:d", {
		description: "Switch to the deep mode profile",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			await withModeErrorHandling(ctx, async () => {
				await applyMode("deep", ctx);
			});
		},
	});

	pi.registerCommand("modes:show", {
		description: "Show the resolved modes config",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			await withModeErrorHandling(ctx, async () => {
				const resolvedConfig = loadConfig(ctx.cwd);
				syncModeFromCurrentState(ctx, { fallbackToSaved: true });
				const currentModel = currentModelSpec(ctx) ?? "(none)";
				const currentThinking = pi.getThinkingLevel();
				const currentMode = findMatchingMode(resolvedConfig, ctx, pi) ?? activeMode;

				report(
					ctx,
					[
						"Modes config",
						formatModesConfig(resolvedConfig),
						`Current model: ${currentModel}`,
						`Current thinking: ${currentThinking}`,
						`Current mode: ${currentMode ?? "(none matched)"}`,
						"Shortcuts: ctrl+1 light, ctrl+2 standard, ctrl+3 deep, alt+m selector",
					].join("\n"),
					"info",
				);
			});
		},
	});

	pi.registerShortcut("ctrl+1", {
		description: "Switch to light mode",
		handler: async (ctx) => {
			await withModeErrorHandling(ctx as NotifyContext, async () => {
				await applyMode("light", ctx as NotifyContext);
			});
		},
	});

	pi.registerShortcut("ctrl+2", {
		description: "Switch to standard mode",
		handler: async (ctx) => {
			await withModeErrorHandling(ctx as NotifyContext, async () => {
				await applyMode("standard", ctx as NotifyContext);
			});
		},
	});

	pi.registerShortcut("ctrl+3", {
		description: "Switch to deep mode",
		handler: async (ctx) => {
			await withModeErrorHandling(ctx as NotifyContext, async () => {
				await applyMode("deep", ctx as NotifyContext);
			});
		},
	});

	pi.registerShortcut("alt+m", {
		description: "Open the mode selector",
		handler: async (ctx) => {
			await withModeErrorHandling(ctx as NotifyContext, async () => {
				await showModeSelector(ctx as ExtensionContext);
			});
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.hasUI) {
			ctx.ui.setEditorComponent((tui, theme, keybindings) => {
				borderSyncEditor = new BorderSyncEditor(tui, theme, keybindings, () => pi.getThinkingLevel(), () => ctx.ui.theme);
				return borderSyncEditor;
			});
		}

		try {
			config = loadConfig(ctx.cwd);
			syncModeFromCurrentState(ctx as NotifyContext, { fallbackToSaved: true });
			updateStatus(ctx as NotifyContext);
			syncEditorBorder();
		} catch (error) {
			config = undefined;
			activeMode = undefined;
			if (ctx.hasUI) ctx.ui.setStatus("modes", undefined);
			const message = error instanceof Error ? error.message : String(error);
			if (!shouldSilenceStartupError(message)) {
				report(ctx as NotifyContext, message, "warning");
			}
		}
	});

	pi.on("model_select", async (_event, ctx) => {
		if (!config) {
			try {
				config = loadConfig(ctx.cwd);
			} catch {
				activeMode = undefined;
				if (ctx.hasUI) ctx.ui.setStatus("modes", undefined);
				return;
			}
		}

		syncModeFromCurrentState(ctx as NotifyContext);
		updateStatus(ctx as NotifyContext);
	});

	pi.on("before_agent_start", async (_event, ctx) => {
		if (!config) return;
		syncModeFromCurrentState(ctx as NotifyContext);
		updateStatus(ctx as NotifyContext);
	});
}
