import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DefaultPackageManager, getAgentDir, SettingsManager } from "@mariozechner/pi-coding-agent";

const SUBAGENT_CHILD_ENV_KEY = "PI_SUBAGENT_CHILD";
function getStandardExtensionRoots(cwd: string) {
	return [path.join(homedir(), ".pi", "agent", "extensions"), path.join(cwd, ".pi", "extensions")];
}

type SettingsLike = {
	extensions?: string[];
};

function resolvePath(sourcePath: string, baseDir: string) {
	const trimmed = sourcePath.trim();
	if (trimmed.startsWith("~")) {
		return path.join(homedir(), trimmed.slice(1));
	}
	return path.isAbsolute(trimmed) ? trimmed : path.resolve(baseDir, trimmed);
}

function getIdentityFromPath(sourcePath: string) {
	const base = path.basename(sourcePath);
	if (base === "index.ts" || base === "index.js" || base === "index.mts" || base === "index.mjs") {
		return path.basename(path.dirname(sourcePath));
	}
	return base;
}

function isExtensionFile(filePath: string) {
	return /\.(?:ts|js|mts|mjs)$/.test(filePath) && !filePath.endsWith(".d.ts");
}

function hasIndexEntry(dirPath: string) {
	return ["index.ts", "index.js", "index.mts", "index.mjs"].some((entry) => existsSync(path.join(dirPath, entry)));
}

function shouldTreatDirectoryAsExtension(dirPath: string) {
	return existsSync(path.join(dirPath, "package.json")) || hasIndexEntry(dirPath);
}

function expandDirectorySource(dirPath: string) {
	if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) return [] as string[];

	if (shouldTreatDirectoryAsExtension(dirPath)) {
		return [dirPath];
	}

	const entries = readdirSync(dirPath, { withFileTypes: true });
	const sources: string[] = [];

	for (const entry of entries) {
		const entryPath = path.join(dirPath, entry.name);
		if (entry.isFile()) {
			if (isExtensionFile(entryPath)) sources.push(entryPath);
			continue;
		}

		if (!entry.isDirectory()) continue;
		if (shouldTreatDirectoryAsExtension(entryPath)) {
			sources.push(entryPath);
		}
	}

	return sources;
}

function getConfiguredExtensionSources(cwd: string) {
	try {
		const settings = SettingsManager.create(cwd);
		const globalSettings = settings.getGlobalSettings() as SettingsLike;
		const projectSettings = settings.getProjectSettings() as SettingsLike;
		const extensions = projectSettings.extensions ?? globalSettings.extensions ?? [];
		const baseDir = projectSettings.extensions !== undefined ? path.join(cwd, ".pi") : path.join(homedir(), ".pi", "agent");
		return extensions.map((sourcePath) => resolvePath(sourcePath, baseDir));
	} catch {
		return [] as string[];
	}
}

async function collectCandidateExtensionSources(cwd: string) {
	try {
		const settingsManager = SettingsManager.create(cwd);
		const packageManager = new DefaultPackageManager({ cwd, agentDir: getAgentDir(), settingsManager });
		const resolved = await packageManager.resolve(async () => "skip");
		return resolved.extensions.filter((extension) => extension.enabled).map((extension) => extension.path);
	} catch {
		const sources = new Set<string>();

		for (const root of [...getStandardExtensionRoots(cwd), ...getConfiguredExtensionSources(cwd)]) {
			if (!existsSync(root)) continue;
			if (statSync(root).isFile()) {
				sources.add(root);
				continue;
			}
			for (const source of expandDirectorySource(root)) {
				sources.add(source);
			}
		}

		return [...sources];
	}
}

export async function listCandidateExtensionIdentities(cwd: string) {
	return [...new Set((await collectCandidateExtensionSources(cwd)).map((sourcePath) => getIdentityFromPath(sourcePath)))].sort((a, b) =>
		a.localeCompare(b),
	);
}

export function isSubagentChildProcess(env: NodeJS.ProcessEnv = process.env) {
	return env[SUBAGENT_CHILD_ENV_KEY] === "1";
}

export function buildSubagentChildEnvironment() {
	return {
		...process.env,
		[SUBAGENT_CHILD_ENV_KEY]: "1",
	};
}

export async function buildChildExtensionArgs(cwd: string, disabledExtensions: string[]) {
	const disabled = new Set(disabledExtensions.map((name) => name.trim()).filter(Boolean));
	const allowedSources = (await collectCandidateExtensionSources(cwd)).filter((sourcePath) => !disabled.has(getIdentityFromPath(sourcePath)));
	const args = ["--no-extensions"];

	for (const sourcePath of allowedSources) {
		args.push("-e", sourcePath);
	}

	return args;
}

export function describeExtensionIdentity(sourcePath: string) {
	return getIdentityFromPath(sourcePath);
}
