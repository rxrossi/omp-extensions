import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@mariozechner/pi-coding-agent";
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
	const labels = models.map(toModelLabel);
	const choice = await ctx.ui.select(`Choose model for ${modeName}:`, labels);
	if (!choice) return undefined;
	return models[labels.indexOf(choice)];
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
					ctx.ui.notify("No usable models are currently available in this pi setup.", "error");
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
