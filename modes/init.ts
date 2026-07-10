import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@mariozechner/pi-coding-agent";
import { Container, fuzzyFilter, Input, Key, matchesKey, Text } from "@mariozechner/pi-tui";
import { getModesConfigTargetPaths, type ThinkingLevel } from "./config";

const THINKING_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

type AvailableModel = {
	provider: string;
	id: string;
	name?: string;
	reasoning?: boolean;
};

function requireInteractiveUI(ctx: ExtensionCommandContext) {
	if (!ctx.hasUI) {
		throw new Error("/modes:init requires interactive mode.");
	}
}

function toModelSpec(model: AvailableModel) {
	return `${model.provider}/${model.id}`;
}

function toModelLabel(model: AvailableModel) {
	const spec = toModelSpec(model);
	return model.name && model.name !== model.id ? `${spec} — ${model.name}` : spec;
}

function createBorder(theme: { fg: (color: string, text: string) => string; boxRound?: { horizontal?: string } }) {
	return {
		render(width: number) {
			const horizontal = theme.boxRound?.horizontal ?? "─";
			return [theme.fg("accent", horizontal.repeat(Math.max(1, width)))];
		},
		invalidate() {},
	};
}

async function chooseConfigTarget(ctx: ExtensionCommandContext) {
	const paths = getModesConfigTargetPaths(ctx.cwd);
	const choice = await ctx.ui.select("Create modes config where?", [
		`Project config (${paths.project})`,
		`Global config (${paths.global})`,
	]);

	if (!choice) return undefined;
	return choice.startsWith("Project config") ? paths.project : paths.global;
}

async function chooseModel(ctx: ExtensionCommandContext, modeName: string, models: AvailableModel[]) {
	const items = models.map((model) => ({
		value: toModelSpec(model),
		label: toModelLabel(model),
		provider: model.provider,
		id: model.id,
	}));

	const choice = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
		const container = new Container();
		const searchInput = new Input();
		const filterText = new Text("", 1, 0);
		const listContainer = new Container();
		let filteredItems = items;
		let selectedIndex = 0;

		function updateList() {
			listContainer.clear();
			filterText.setText(theme.fg("dim", `Filter: ${searchInput.getValue() || "(none)"} • ${filteredItems.length} match${filteredItems.length === 1 ? "" : "es"}`));

			if (filteredItems.length === 0) {
				listContainer.addChild(new Text(theme.fg("warning", "  No matching models"), 0, 0));
				return;
			}

			const maxVisible = 10;
			const startIndex = Math.max(0, Math.min(selectedIndex - Math.floor(maxVisible / 2), filteredItems.length - maxVisible));
			const endIndex = Math.min(startIndex + maxVisible, filteredItems.length);

			for (let index = startIndex; index < endIndex; index += 1) {
				const item = filteredItems[index];
				if (!item) continue;
				const isSelected = index === selectedIndex;
				const prefix = isSelected ? theme.fg("accent", "→ ") : "  ";
				const modelText = isSelected ? theme.fg("accent", item.id) : item.id;
				const providerText = theme.fg("muted", `[${item.provider}]`);
				listContainer.addChild(new Text(`${prefix}${modelText} ${providerText}`, 0, 0));
			}

			if (startIndex > 0 || endIndex < filteredItems.length) {
				listContainer.addChild(new Text(theme.fg("dim", `  (${selectedIndex + 1}/${filteredItems.length})`), 0, 0));
			}
		}

		function filterItems(query: string) {
			filteredItems = query
				? fuzzyFilter(items, query, (item) => `${item.id} ${item.provider} ${item.value} ${item.label}`)
				: items;
			selectedIndex = Math.min(selectedIndex, Math.max(0, filteredItems.length - 1));
			updateList();
		}

		searchInput.setValue("");
		container.addChild(createBorder(theme));
		container.addChild(new Text(theme.fg("accent", theme.bold(`Choose model for ${modeName}:`)), 1, 0));
		container.addChild(new Text(theme.fg("dim", "Type in the search box • ↑↓ navigate • enter select • esc cancel"), 1, 0));
		container.addChild(searchInput);
		container.addChild(filterText);
		container.addChild(listContainer);
		container.addChild(createBorder(theme));
		filterItems("");

		return {
			get focused() {
				return searchInput.focused;
			},
			set focused(value: boolean) {
				searchInput.focused = value;
			},
			render: (width) => container.render(width),
			invalidate: () => container.invalidate(),
			handleInput: (data) => {
				if (matchesKey(data, Key.escape)) {
					done(null);
					return;
				}

				if (matchesKey(data, Key.up)) {
					if (filteredItems.length > 0) {
						selectedIndex = selectedIndex === 0 ? filteredItems.length - 1 : selectedIndex - 1;
						updateList();
						tui.requestRender();
					}
					return;
				}

				if (matchesKey(data, Key.down)) {
					if (filteredItems.length > 0) {
						selectedIndex = selectedIndex === filteredItems.length - 1 ? 0 : selectedIndex + 1;
						updateList();
						tui.requestRender();
					}
					return;
				}

				if (matchesKey(data, Key.enter)) {
					const selected = filteredItems[selectedIndex];
					if (selected) done(selected.value);
					return;
				}

				searchInput.handleInput(data);
				filterItems(searchInput.getValue());
				tui.requestRender();
			},
		};
	});

	if (!choice) return undefined;
	return models.find((model) => toModelSpec(model) === choice);
}

async function chooseThinkingLevel(ctx: ExtensionCommandContext, modeName: string, model: AvailableModel) {
	const allowedLevels = model.reasoning === false ? (["off"] as ThinkingLevel[]) : THINKING_LEVELS;
	const choice = await ctx.ui.select(
		`Choose thinking level for ${modeName} (${toModelSpec(model)}):`,
		allowedLevels.map((level) => (level === "off" && model.reasoning === false ? `${level} (required for this model)` : level)),
	);
	if (!choice) return undefined;
	return choice.split(" ")[0] as ThinkingLevel;
}

async function confirmOverwriteIfNeeded(ctx: ExtensionCommandContext, targetPath: string) {
	if (!existsSync(targetPath)) return true;
	return await ctx.ui.confirm("Overwrite existing modes config?", targetPath);
}

export function registerModesInitCommand(pi: ExtensionAPI) {
	pi.registerCommand("modes:init", {
		description: "Interactively create a modes config",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			try {
				requireInteractiveUI(ctx);

				const available = ((await ctx.modelRegistry.getAvailable()) as AvailableModel[])
					.filter((model) => typeof model?.provider === "string" && typeof model?.id === "string")
					.sort((a, b) => toModelSpec(a).localeCompare(toModelSpec(b)));

				if (available.length === 0) {
					ctx.ui.notify("No usable models are currently available in this OMP setup.", "error");
					return;
				}

				const targetPath = await chooseConfigTarget(ctx);
				if (!targetPath) {
					ctx.ui.notify("Cancelled /modes:init", "info");
					return;
				}

				const canOverwrite = await confirmOverwriteIfNeeded(ctx, targetPath);
				if (!canOverwrite) {
					ctx.ui.notify("Cancelled /modes:init", "info");
					return;
				}

				const lightModel = await chooseModel(ctx, "light", available);
				if (!lightModel) return void ctx.ui.notify("Cancelled /modes:init", "info");
				const lightThinking = await chooseThinkingLevel(ctx, "light", lightModel);
				if (!lightThinking) return void ctx.ui.notify("Cancelled /modes:init", "info");

				const standardModel = await chooseModel(ctx, "standard", available);
				if (!standardModel) return void ctx.ui.notify("Cancelled /modes:init", "info");
				const standardThinking = await chooseThinkingLevel(ctx, "standard", standardModel);
				if (!standardThinking) return void ctx.ui.notify("Cancelled /modes:init", "info");

				const deepModel = await chooseModel(ctx, "deep", available);
				if (!deepModel) return void ctx.ui.notify("Cancelled /modes:init", "info");
				const deepThinking = await chooseThinkingLevel(ctx, "deep", deepModel);
				if (!deepThinking) return void ctx.ui.notify("Cancelled /modes:init", "info");

				const config = {
					profiles: {
						light: { model: toModelSpec(lightModel), thinking: lightThinking },
						standard: { model: toModelSpec(standardModel), thinking: standardThinking },
						deep: { model: toModelSpec(deepModel), thinking: deepThinking },
					},
				};

				await mkdir(path.dirname(targetPath), { recursive: true });
				await writeFile(targetPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
				ctx.ui.notify(`Created modes config at ${targetPath}`, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
