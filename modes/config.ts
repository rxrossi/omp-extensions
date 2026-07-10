import { accessSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
export type ModeName = "light" | "standard" | "deep";

export type ModeProfileConfig = {
	model: string;
	thinking: ThinkingLevel;
};

export type ModesConfig = {
	sourcePath: string;
	profiles: Record<ModeName, ModeProfileConfig>;
};

const REQUIRED_MODES: ModeName[] = ["light", "standard", "deep"];
const VALID_THINKING_LEVELS = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh"]);

function fileExists(filePath: string) {
	try {
		accessSync(filePath);
		return true;
	} catch {
		return false;
	}
}

function findProjectConfigPath(cwd: string) {
	let dir = path.resolve(cwd);

	while (true) {
		const candidate = path.join(dir, ".omp", "modes.json");
		if (fileExists(candidate)) return candidate;

		const parent = path.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

function readJson(filePath: string) {
	let raw: string;
	try {
		raw = readFileSync(filePath, "utf8");
	} catch (error) {
		throw new Error(`Failed to read modes config at ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
	}

	try {
		return JSON.parse(raw) as unknown;
	} catch (error) {
		throw new Error(`Invalid JSON in modes config at ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function assertString(value: unknown, label: string, filePath: string): string {
	if (typeof value !== "string" || value.trim() === "") {
		throw new Error(`Invalid modes config at ${filePath}: ${label} must be a non-empty string`);
	}
	return value;
}

function parseProfile(filePath: string, modeName: ModeName, value: unknown): ModeProfileConfig {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`Invalid modes config at ${filePath}: profiles.${modeName} must be an object with model and thinking`);
	}

	const profile = value as Record<string, unknown>;
	const model = assertString(profile.model, `profiles.${modeName}.model`, filePath);
	const thinking = assertString(profile.thinking, `profiles.${modeName}.thinking`, filePath);

	if (!VALID_THINKING_LEVELS.has(thinking as ThinkingLevel)) {
		throw new Error(
			`Invalid modes config at ${filePath}: profiles.${modeName}.thinking must be one of ${Array.from(VALID_THINKING_LEVELS).join(", ")}`,
		);
	}

	return { model, thinking: thinking as ThinkingLevel };
}

function validateConfigShape(filePath: string, raw: unknown): ModesConfig {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error(`Invalid modes config at ${filePath}: expected a JSON object at the top level`);
	}

	const data = raw as Record<string, unknown>;
	const allowedTopLevelKeys = new Set(["profiles"]);
	const unexpectedKeys = Object.keys(data).filter((key) => !allowedTopLevelKeys.has(key));
	if (unexpectedKeys.length > 0) {
		throw new Error(
			`Invalid modes config at ${filePath}: unexpected top-level key(s): ${unexpectedKeys.join(", ")}. Allowed key is profiles.`,
		);
	}

	const profilesRaw = data.profiles;
	if (!profilesRaw || typeof profilesRaw !== "object" || Array.isArray(profilesRaw)) {
		throw new Error(`Invalid modes config at ${filePath}: profiles must be an object containing light, standard, and deep`);
	}

	const profilesRecord = profilesRaw as Record<string, unknown>;
	const profileKeys = Object.keys(profilesRecord);
	const missingModes = REQUIRED_MODES.filter((name) => !(name in profilesRecord));
	if (missingModes.length > 0) {
		throw new Error(`Invalid modes config at ${filePath}: missing required profile(s): ${missingModes.join(", ")}`);
	}

	const extraModes = profileKeys.filter((key) => !REQUIRED_MODES.includes(key as ModeName));
	if (extraModes.length > 0) {
		throw new Error(`Invalid modes config at ${filePath}: unexpected profile key(s): ${extraModes.join(", ")}`);
	}

	return {
		sourcePath: filePath,
		profiles: {
			light: parseProfile(filePath, "light", profilesRecord.light),
			standard: parseProfile(filePath, "standard", profilesRecord.standard),
			deep: parseProfile(filePath, "deep", profilesRecord.deep),
		},
	};
}

export function getModesConfigTargetPaths(cwd: string) {
	return {
		project: path.join(cwd, ".omp", "modes.json"),
		global: path.join(homedir(), ".omp", "agent", "modes.json"),
	};
}

export function loadModesConfig(cwd: string): ModesConfig {
	const projectConfigPath = findProjectConfigPath(cwd);
	const globalConfigPath = getModesConfigTargetPaths(cwd).global;

	const sourcePath = projectConfigPath ?? (fileExists(globalConfigPath) ? globalConfigPath : undefined);
	if (!sourcePath) {
		throw new Error(`No modes config found. Create .omp/modes.json or ${globalConfigPath}.`);
	}

	return validateConfigShape(sourcePath, readJson(sourcePath));
}

export function formatModesConfig(config: ModesConfig) {
	const profileLines = REQUIRED_MODES.map((name) => {
		const profile = config.profiles[name];
		return `- ${name}: model=${profile.model}, thinking=${profile.thinking}`;
	}).join("\n");

	return [`Source: ${config.sourcePath}`, "Profiles:", profileLines].join("\n");
}
