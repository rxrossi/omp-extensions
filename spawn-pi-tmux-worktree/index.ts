import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type SpawnPiTmuxWorktreeParams = {
	name: string;
	prompt: string;
};

type SpawnPiTmuxWorktreeDetails = {
	name: string;
	baseRef: string;
	baseRefSource: string;
	repoKey: string;
	setupCommands: string[];
	setupSource: string;
	gitRoot: string;
	worktreeDir: string;
	promptFile: string;
	runScript: string;
	tmuxWindowName: string;
};

type SetupConfig = {
	repos?: Record<string, { setupCommands?: string[] }>;
};

const TOOL_NAME = "spawn_omp_tmux_worktree";
const SPAWN_COMMAND_NAME = "omp-tmux-worktree:spawn";
const SETUP_REPO_COMMAND_NAME = "omp-tmux-worktree:setup-repo";
const FORGET_SETUP_COMMAND_NAME = "omp-tmux-worktree:forget-setup";
const CONFIG_PATH = join(homedir(), ".omp", "agent", "spawn-omp-tmux-worktree.json");
const AI_SETUP_CHOICE = "Figure out using AI";
const MANUAL_SETUP_CHOICE = "Type manually";
const KEEP_SETUP_CHOICE = "Keep existing";

class InformationalAbort extends Error {}

const SpawnPiTmuxWorktreeParamsSchema = Type.Object({
	name: Type.String({
		description: "New worktree and branch name. Use a short git-safe name with no spaces or slashes.",
		minLength: 1,
		pattern: "^[A-Za-z0-9._-]+$",
	}),
	prompt: Type.String({
		description: "Initial prompt for the OMP instance that will start in the new tmux window.",
		minLength: 1,
	}),
});

function trim(value: string) {
	return value.trim().replace(/\r?\n$/, "");
}

function shellQuote(value: string) {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function validateName(name: string) {
	if (!/^[A-Za-z0-9._-]+$/.test(name)) {
		throw new Error("name must contain only letters, numbers, dot, underscore, or dash");
	}
	if (name === "." || name === ".." || name.startsWith("-")) {
		throw new Error("name must not be '.', '..', or start with '-'");
	}
}

async function pathExists(path: string) {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

async function ensureInsideTmux(pi: ExtensionAPI) {
	if (!process.env.TMUX) {
		throw new Error("spawn_omp_tmux_worktree must be called from inside tmux");
	}

	const result = await pi.exec("tmux", ["display-message", "-p", "#{session_name}"], { timeout: 2000 });
	if (result.code !== 0) {
		throw new Error(`tmux is unavailable: ${trim(result.stderr || result.stdout)}`);
	}
}

async function currentGitRoot(pi: ExtensionAPI, cwd: string) {
	const result = await pi.exec("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: 5000 });
	if (result.code !== 0) {
		throw new Error(`not inside a git worktree: ${trim(result.stderr || result.stdout)}`);
	}
	return trim(result.stdout);
}

async function checkRefName(pi: ExtensionAPI, name: string, gitRoot: string) {
	const result = await pi.exec("git", ["check-ref-format", "--branch", name], { cwd: gitRoot, timeout: 5000 });
	if (result.code !== 0) {
		throw new Error(`invalid git branch name '${name}': ${trim(result.stderr || result.stdout)}`);
	}
}

async function defaultBaseRef(pi: ExtensionAPI, gitRoot: string) {
	const originHead = await pi.exec("git", ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], {
		cwd: gitRoot,
		timeout: 5000,
	});
	const originHeadRef = trim(originHead.stdout);
	if (originHead.code === 0 && originHeadRef) {
		return { ref: originHeadRef, source: "origin/HEAD" };
	}

	const upstream = await pi.exec("git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], {
		cwd: gitRoot,
		timeout: 5000,
	});
	const upstreamRef = trim(upstream.stdout);
	if (upstream.code === 0 && upstreamRef) {
		return { ref: upstreamRef, source: "current upstream fallback" };
	}

	const currentBranch = await pi.exec("git", ["branch", "--show-current"], { cwd: gitRoot, timeout: 5000 });
	const currentBranchRef = trim(currentBranch.stdout);
	if (currentBranch.code === 0 && currentBranchRef) {
		return { ref: currentBranchRef, source: "current branch fallback" };
	}

	return { ref: "HEAD", source: "HEAD fallback" };
}

function normalizeRemoteUrl(url: string) {
	let value = trim(url).replace(/\.git$/, "");
	const scpLike = value.match(/^[^@]+@([^:]+):(.+)$/);
	if (scpLike) return `${scpLike[1]}/${scpLike[2]}`;

	try {
		const parsed = new URL(value);
		return `${parsed.hostname}${parsed.pathname}`.replace(/^(.+)\/$/, "$1");
	} catch {
		return value;
	}
}

async function repoKey(pi: ExtensionAPI, gitRoot: string) {
	const result = await pi.exec("git", ["config", "--get", "remote.origin.url"], { cwd: gitRoot, timeout: 5000 });
	const originUrl = trim(result.stdout);
	if (result.code === 0 && originUrl) return normalizeRemoteUrl(originUrl);
	return `local:${gitRoot}`;
}

async function readSetupConfig(): Promise<SetupConfig> {
	try {
		const raw = await readFile(CONFIG_PATH, "utf8");
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		if ("repos" in parsed && (!parsed.repos || typeof parsed.repos !== "object" || Array.isArray(parsed.repos))) {
			return { ...parsed, repos: {} } as SetupConfig;
		}
		return parsed as SetupConfig;
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return {};
		throw error;
	}
}

async function writeSetupConfig(config: SetupConfig) {
	await mkdir(dirname(CONFIG_PATH), { recursive: true, mode: 0o700 });
	await writeFile(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

function normalizeSetupCommands(value: unknown) {
	if (!Array.isArray(value)) return undefined;
	return value.flatMap((item) => (typeof item === "string" ? item.split(/\r?\n/) : [])).map((line) => line.trim()).filter(Boolean);
}

function parseSetupCommands(text: string) {
	return text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith("#"));
}

function setupEditorPrefill(commands?: string[]) {
	return [
		"# One command per line. Lines starting with # are ignored.",
		"# Leave empty for no setup commands.",
		"# These will be saved globally for this repo.",
		...(commands?.length ? ["", ...commands] : []),
	].join("\n");
}

async function saveSetupCommands(key: string, config: SetupConfig, commands: string[]) {
	const repos = config.repos ?? {};
	const existing = repos[key] && typeof repos[key] === "object" && !Array.isArray(repos[key]) ? repos[key] : {};
	repos[key] = { ...existing, setupCommands: commands };
	config.repos = repos;
	await writeSetupConfig(config);
}

function buildSetupDiscoveryPrompt(key: string, gitRoot: string) {
	return [
		`Figure out the setup commands for new git worktrees in this repo: ${gitRoot}`,
		"",
		"Goal: configure the global spawn-omp-tmux-worktree extension so future runs know how to set up this repo before launching OMP.",
		"",
		"Instructions:",
		"1. Inspect repo files/scripts/docs to determine commands needed in a freshly-created worktree before starting OMP.",
		"2. Do not guess. If no setup is needed, use an empty array.",
		"3. Update this JSON file, preserving existing entries:",
		`   ${CONFIG_PATH}`,
		"4. Set this repo key:",
		`   ${key}`,
		"5. Shape:",
		'   { "repos": { "<repo-key>": { "setupCommands": ["command one", "command two"] } } }',
		"6. Report the commands you saved. Do not spawn a worktree yet.",
	].join("\n");
}

async function resolveSetupCommands(pi: ExtensionAPI, gitRoot: string, ctx: ExtensionContext) {
	const key = await repoKey(pi, gitRoot);
	const config = await readSetupConfig();
	const configured = normalizeSetupCommands(config.repos?.[key]?.setupCommands);
	if (configured) return { repoKey: key, commands: configured, source: CONFIG_PATH };

	if (!ctx.hasUI) {
		throw new Error(`No setup configured for ${key}. Add setupCommands in ${CONFIG_PATH}.`);
	}

	const choice = await ctx.ui.select(`No setup configured for ${key}`, [AI_SETUP_CHOICE, MANUAL_SETUP_CHOICE, "Cancel"]);
	if (choice === AI_SETUP_CHOICE) {
		pi.sendUserMessage(buildSetupDiscoveryPrompt(key, gitRoot), ctx.isIdle() ? undefined : { deliverAs: "followUp" });
		throw new InformationalAbort(`Sent AI setup-discovery request. Rerun /${SPAWN_COMMAND_NAME} after it saves the config.`);
	}
	if (choice !== MANUAL_SETUP_CHOICE) throw new Error("Cancelled: no setup configured");

	const edited = await ctx.ui.editor(`Setup commands for ${key}`, setupEditorPrefill());
	if (edited === undefined) throw new Error("Cancelled: no setup configured");

	const commands = parseSetupCommands(edited);
	await saveSetupCommands(key, config, commands);
	return { repoKey: key, commands, source: `${CONFIG_PATH} (entered now)` };
}

function buildSetupBlock(commands: string[]) {
	if (commands.length === 0) return 'echo "No setup commands configured"\n';
	return commands.map((command) => `echo ${shellQuote(`+ ${command}`)}\n${command}`).join("\n\n");
}

function buildRunScript(worktreeDir: string, promptFile: string, setupCommands: string[]) {
	return `#!/usr/bin/env bash
set -Eeuo pipefail

WORKTREE_DIR=${shellQuote(worktreeDir)}
PROMPT_FILE=${shellQuote(promptFile)}

on_error() {
	status=$?
	echo
	echo "Command failed with exit code $status"
	echo "Worktree: $WORKTREE_DIR"
	echo "Prompt:   $PROMPT_FILE"
	exec "\${SHELL:-/bin/bash}"
}
trap on_error ERR

cd "$WORKTREE_DIR"
echo "Worktree: $WORKTREE_DIR"
echo "Prompt:   $PROMPT_FILE"
echo

${buildSetupBlock(setupCommands)}

trap - ERR
echo
echo "Starting OMP..."
set +e
omp --auto-approve "@$PROMPT_FILE"
status=$?
set -e
echo
echo "OMP exited with status $status"
exec "\${SHELL:-/bin/bash}"
`;
}

async function spawnPiTmuxWorktree(
	pi: ExtensionAPI,
	params: SpawnPiTmuxWorktreeParams,
	ctx: ExtensionContext,
): Promise<SpawnPiTmuxWorktreeDetails> {
	const name = params.name.trim();
	const prompt = params.prompt.trim();
	if (!prompt) throw new Error("prompt must not be empty");
	validateName(name);

	await ensureInsideTmux(pi);

	const gitRoot = await currentGitRoot(pi, ctx.cwd);
	await checkRefName(pi, name, gitRoot);
	const setup = await resolveSetupCommands(pi, gitRoot, ctx);

	const repoDir = dirname(gitRoot);
	const worktreeDir = resolve(repoDir, name);
	if (basename(worktreeDir) !== name || dirname(worktreeDir) !== repoDir) {
		throw new Error("resolved worktree path escaped the repository parent directory");
	}
	if (await pathExists(worktreeDir)) {
		throw new Error(`worktree path already exists: ${worktreeDir}`);
	}

	const tempDir = await mkPromptTempDir(name);
	const promptFile = join(tempDir, "prompt.md");
	const runScript = join(tempDir, "run.sh");
	await writeFile(promptFile, `${prompt}\n`, { mode: 0o600 });
	await writeFile(runScript, buildRunScript(worktreeDir, promptFile, setup.commands), { mode: 0o700 });

	const baseRef = await defaultBaseRef(pi, gitRoot);
	const addResult = await pi.exec("git", ["worktree", "add", "-b", name, worktreeDir, baseRef.ref], { cwd: gitRoot, timeout: 120000 });
	if (addResult.code !== 0) {
		throw new Error(`git worktree add failed: ${trim(addResult.stderr || addResult.stdout)}`);
	}

	const tmuxResult = await pi.exec(
		"tmux",
		["new-window", "-d", "-c", worktreeDir, "-n", name, `/bin/bash ${shellQuote(runScript)}`],
		{ timeout: 5000 },
	);
	if (tmuxResult.code !== 0) {
		throw new Error(`tmux new-window failed after creating worktree at ${worktreeDir}: ${trim(tmuxResult.stderr || tmuxResult.stdout)}`);
	}

	return {
		name,
		baseRef: baseRef.ref,
		baseRefSource: baseRef.source,
		repoKey: setup.repoKey,
		setupCommands: setup.commands,
		setupSource: setup.source,
		gitRoot,
		worktreeDir,
		promptFile,
		runScript,
		tmuxWindowName: name,
	};
}

async function mkPromptTempDir(name: string) {
	const safe = name.replace(/[^A-Za-z0-9._-]/g, "-");
	const dir = join(tmpdir(), "spawn-pi-tmux-worktree", safe);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	return dir;
}

function parseCommandArgs(args: string) {
	const trimmed = args.trim();
	if (!trimmed) return undefined;
	const firstWhitespace = trimmed.search(/\s/);
	if (firstWhitespace === -1) {
		return { name: trimmed, prompt: "" };
	}
	return {
		name: trimmed.slice(0, firstWhitespace),
		prompt: trimmed.slice(firstWhitespace).trim(),
	};
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: TOOL_NAME,
		label: "Spawn OMP Tmux Worktree",
		description:
			"Create a fresh git worktree from the repository default branch, open a detached tmux window, run setup, then start an interactive OMP instance with the given prompt. Does not switch tmux focus.",
		promptSnippet:
			"Create a fresh default-branch-based git worktree and detached tmux window, then start interactive OMP there after setup succeeds.",
		promptGuidelines: [
			"Use spawn_omp_tmux_worktree when the user wants a separate OMP to start work in a new default-branch-based git worktree inside tmux.",
			"spawn_omp_tmux_worktree creates a fresh worktree only; do not use it to reuse existing worktrees.",
		],
		parameters: SpawnPiTmuxWorktreeParamsSchema,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const details = await spawnPiTmuxWorktree(pi, params as SpawnPiTmuxWorktreeParams, ctx);
			return {
				content: [
					{
						type: "text",
						text: `Created worktree ${details.worktreeDir} from ${details.baseRef} (${details.baseRefSource}) and started detached tmux window '${details.tmuxWindowName}'. OMP will launch after configured setup succeeds. Setup: ${details.setupCommands.length} command(s) from ${details.setupSource}.`,
					},
				],
				details,
			};
		},
	});

	pi.registerCommand(SPAWN_COMMAND_NAME, {
		description: "Create default-branch-based worktree in detached tmux window and start OMP with a prompt",
		handler: async (args, ctx) => {
			const parsed = parseCommandArgs(args);
			if (!parsed) {
				ctx.ui.notify(`Usage: /${SPAWN_COMMAND_NAME} <name> <prompt>`, "warning");
				return;
			}

			let prompt = parsed.prompt;
			if (!prompt) {
				const edited = await ctx.ui.editor(`Prompt for new OMP worktree '${parsed.name}'`, "");
				prompt = edited?.trim() ?? "";
			}
			if (!prompt) {
				ctx.ui.notify("Cancelled: prompt is empty", "warning");
				return;
			}

			try {
				const details = await spawnPiTmuxWorktree(pi, { name: parsed.name, prompt }, ctx);
				ctx.ui.notify(`Started detached tmux window '${details.tmuxWindowName}' for ${details.worktreeDir}`, "info");
			} catch (error) {
				if (error instanceof InformationalAbort) {
					ctx.ui.notify(error.message, "info");
					return;
				}
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	pi.registerCommand(SETUP_REPO_COMMAND_NAME, {
		description: "Configure worktree setup commands for the current repo",
		handler: async (_args, ctx) => {
			try {
				if (!ctx.hasUI) {
					ctx.ui.notify(`Cannot configure setup without UI. Edit ${CONFIG_PATH} manually.`, "error");
					return;
				}

				const gitRoot = await currentGitRoot(pi, ctx.cwd);
				const key = await repoKey(pi, gitRoot);
				const config = await readSetupConfig();
				const configured = normalizeSetupCommands(config.repos?.[key]?.setupCommands);
				const choices = configured ? [AI_SETUP_CHOICE, MANUAL_SETUP_CHOICE, KEEP_SETUP_CHOICE, "Cancel"] : [AI_SETUP_CHOICE, MANUAL_SETUP_CHOICE, "Cancel"];
				const choice = await ctx.ui.select(configured ? `Setup already configured for ${key}` : `Setup repo ${key}`, choices);

				if (choice === AI_SETUP_CHOICE) {
					pi.sendUserMessage(buildSetupDiscoveryPrompt(key, gitRoot), ctx.isIdle() ? undefined : { deliverAs: "followUp" });
					ctx.ui.notify(`Sent AI setup-discovery request for ${key}`, "info");
					return;
				}
				if (choice === KEEP_SETUP_CHOICE) {
					ctx.ui.notify(`Kept existing setup for ${key}`, "info");
					return;
				}
				if (choice !== MANUAL_SETUP_CHOICE) {
					ctx.ui.notify("Cancelled", "warning");
					return;
				}

				const edited = await ctx.ui.editor(`Setup commands for ${key}`, setupEditorPrefill(configured));
				if (edited === undefined) {
					ctx.ui.notify("Cancelled", "warning");
					return;
				}

				const commands = parseSetupCommands(edited);
				await saveSetupCommands(key, config, commands);
				ctx.ui.notify(`Saved ${commands.length} setup command(s) for ${key}`, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	pi.registerCommand(FORGET_SETUP_COMMAND_NAME, {
		description: "Forget saved worktree setup commands for the current repo",
		handler: async (_args, ctx) => {
			try {
				const gitRoot = await currentGitRoot(pi, ctx.cwd);
				const key = await repoKey(pi, gitRoot);
				const config = await readSetupConfig();
				if (!config.repos || !(key in config.repos)) {
					ctx.ui.notify(`No saved setup found for ${key}`, "info");
					return;
				}

				delete config.repos[key];
				await writeSetupConfig(config);
				ctx.ui.notify(`Forgot saved setup for ${key}. Next /${SPAWN_COMMAND_NAME} will ask again.`, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
