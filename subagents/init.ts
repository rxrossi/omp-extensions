import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@mariozechner/pi-coding-agent";
import type { ThinkingLevel } from "./config";
import { listCandidateExtensionIdentities } from "./child-env";

const THINKING_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
const RECOMMENDED_DISABLED = new Set(["subagents", "notify-on-agent-end.ts"]);

type AvailableModel = {
	provider: string;
	id: string;
	name?: string;
	reasoning?: boolean;
};

function requireInteractiveUI(ctx: ExtensionCommandContext) {
	if (!ctx.hasUI) {
		throw new Error("/subagents:init requires interactive mode.");
	}
}

function toModelSpec(model: AvailableModel) {
	return `${model.provider}/${model.id}`;
}

function toModelLabel(model: AvailableModel) {
	const spec = toModelSpec(model);
	return model.name && model.name !== model.id ? `${spec} — ${model.name}` : spec;
}

function getConfigTargetPaths(cwd: string) {
	return {
		project: path.join(cwd, ".pi", "subagents.json"),
		global: path.join(homedir(), ".pi", "agent", "subagents.json"),
	};
}

async function chooseConfigTarget(ctx: ExtensionCommandContext) {
	const paths = getConfigTargetPaths(ctx.cwd);
	const choice = await ctx.ui.select("Create subagents config where?", [
		`Project config (${paths.project})`,
		`Global config (${paths.global})`,
	]);

	if (!choice) return undefined;
	return choice.startsWith("Project config") ? paths.project : paths.global;
}

async function chooseModel(ctx: ExtensionCommandContext, profileName: string, models: AvailableModel[]) {
	const labels = models.map(toModelLabel);
	const choice = await ctx.ui.select(`Choose model for ${profileName}:`, labels);
	if (!choice) return undefined;
	return models[labels.indexOf(choice)];
}

async function chooseThinkingLevel(ctx: ExtensionCommandContext, profileName: string, model: AvailableModel) {
	const allowedLevels = model.reasoning === false ? (["off"] as ThinkingLevel[]) : THINKING_LEVELS;
	const choice = await ctx.ui.select(
		`Choose thinking level for ${profileName} (${toModelSpec(model)}):`,
		allowedLevels.map((level) => (level === "off" && model.reasoning === false ? `${level} (required for this model)` : level)),
	);
	if (!choice) return undefined;
	return choice.split(" ")[0] as ThinkingLevel;
}

async function chooseDisabledExtensions(ctx: ExtensionCommandContext) {
	const candidates = listCandidateExtensionIdentities(ctx.cwd);
	if (candidates.length === 0) return [] as string[];

	const selected = new Set(candidates.filter((name) => RECOMMENDED_DISABLED.has(name)));

	while (true) {
		const options = candidates.map((name) => {
			const marker = selected.has(name) ? "[x]" : "[ ]";
			const recommended = RECOMMENDED_DISABLED.has(name) ? " (recommended)" : "";
			return `${marker} ${name}${recommended}`;
		});
		options.push("Done");

		const choice = await ctx.ui.select(
			`Choose disabledExtensions (${selected.size} selected). Toggle entries, then choose Done.`,
			options,
		);
		if (!choice) return undefined;
		if (choice === "Done") return candidates.filter((name) => selected.has(name));

		const selectedName = candidates.find((name) => choice.includes(` ${name}`));
		if (!selectedName) continue;
		if (selected.has(selectedName)) selected.delete(selectedName);
		else selected.add(selectedName);
	}
}

async function confirmOverwriteIfNeeded(ctx: ExtensionCommandContext, targetPath: string) {
	if (!existsSync(targetPath)) return true;
	return await ctx.ui.confirm("Overwrite existing subagents config?", targetPath);
}

export function registerSubagentInitCommand(pi: ExtensionAPI) {
	pi.registerCommand("subagents:init", {
		description: "Interactively create a subagents config",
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
					ctx.ui.notify("Cancelled /subagents:init", "info");
					return;
				}

				const canOverwrite = await confirmOverwriteIfNeeded(ctx, targetPath);
				if (!canOverwrite) {
					ctx.ui.notify("Cancelled /subagents:init", "info");
					return;
				}

				const lightModel = await chooseModel(ctx, "light", available);
				if (!lightModel) return void ctx.ui.notify("Cancelled /subagents:init", "info");
				const lightThinking = await chooseThinkingLevel(ctx, "light", lightModel);
				if (!lightThinking) return void ctx.ui.notify("Cancelled /subagents:init", "info");

				const standardModel = await chooseModel(ctx, "standard", available);
				if (!standardModel) return void ctx.ui.notify("Cancelled /subagents:init", "info");
				const standardThinking = await chooseThinkingLevel(ctx, "standard", standardModel);
				if (!standardThinking) return void ctx.ui.notify("Cancelled /subagents:init", "info");

				const deepModel = await chooseModel(ctx, "deep", available);
				if (!deepModel) return void ctx.ui.notify("Cancelled /subagents:init", "info");
				const deepThinking = await chooseThinkingLevel(ctx, "deep", deepModel);
				if (!deepThinking) return void ctx.ui.notify("Cancelled /subagents:init", "info");

				const disabledExtensions = await chooseDisabledExtensions(ctx);
				if (!disabledExtensions) {
					ctx.ui.notify("Cancelled /subagents:init", "info");
					return;
				}

				const config = {
					profiles: {
						light: { model: toModelSpec(lightModel), thinking: lightThinking },
						standard: { model: toModelSpec(standardModel), thinking: standardThinking },
						deep: { model: toModelSpec(deepModel), thinking: deepThinking },
					},
					disabledExtensions,
				};

				await mkdir(path.dirname(targetPath), { recursive: true });
				await writeFile(targetPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
				ctx.ui.notify(`Created subagents config at ${targetPath}`, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
