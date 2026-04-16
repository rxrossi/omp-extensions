import { accessSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
export type ProfileName = "light" | "standard" | "deep";

export type ProfileConfig = {
	model: string;
	thinking: ThinkingLevel;
};

export type SubagentsConfig = {
	sourcePath: string;
	profiles: Record<ProfileName, ProfileConfig>;
	disabledExtensions: string[];
};

const REQUIRED_PROFILES: ProfileName[] = ["light", "standard", "deep"];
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
		const candidate = path.join(dir, ".pi", "subagents.json");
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
		throw new Error(`Failed to read subagents config at ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
	}

	try {
		return JSON.parse(raw) as unknown;
	} catch (error) {
		throw new Error(`Invalid JSON in subagents config at ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function assertString(value: unknown, label: string, filePath: string): string {
	if (typeof value !== "string" || value.trim() === "") {
		throw new Error(`Invalid subagents config at ${filePath}: ${label} must be a non-empty string`);
	}
	return value;
}

function parseProfile(filePath: string, profileName: ProfileName, value: unknown): ProfileConfig {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`Invalid subagents config at ${filePath}: profiles.${profileName} must be an object with model and thinking`);
	}

	const profile = value as Record<string, unknown>;
	const model = assertString(profile.model, `profiles.${profileName}.model`, filePath);
	const thinking = assertString(profile.thinking, `profiles.${profileName}.thinking`, filePath);

	if (!VALID_THINKING_LEVELS.has(thinking as ThinkingLevel)) {
		throw new Error(
			`Invalid subagents config at ${filePath}: profiles.${profileName}.thinking must be one of ${Array.from(VALID_THINKING_LEVELS).join(", ")}`,
		);
	}

	return { model, thinking: thinking as ThinkingLevel };
}

function validateConfigShape(filePath: string, raw: unknown): SubagentsConfig {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error(`Invalid subagents config at ${filePath}: expected a JSON object at the top level`);
	}

	const data = raw as Record<string, unknown>;
	const allowedTopLevelKeys = new Set(["profiles", "disabledExtensions"]);
	const unexpectedKeys = Object.keys(data).filter((key) => !allowedTopLevelKeys.has(key));
	if (unexpectedKeys.length > 0) {
		throw new Error(
			`Invalid subagents config at ${filePath}: unexpected top-level key(s): ${unexpectedKeys.join(", ")}. Allowed keys are profiles and disabledExtensions.`,
		);
	}

	const profilesRaw = data.profiles;
	if (!profilesRaw || typeof profilesRaw !== "object" || Array.isArray(profilesRaw)) {
		throw new Error(`Invalid subagents config at ${filePath}: profiles must be an object containing light, standard, and deep`);
	}

	const profilesRecord = profilesRaw as Record<string, unknown>;
	const profileKeys = Object.keys(profilesRecord);
	const missingProfiles = REQUIRED_PROFILES.filter((name) => !(name in profilesRecord));
	if (missingProfiles.length > 0) {
		throw new Error(`Invalid subagents config at ${filePath}: missing required profile(s): ${missingProfiles.join(", ")}`);
	}

	const extraProfiles = profileKeys.filter((key) => !REQUIRED_PROFILES.includes(key as ProfileName));
	if (extraProfiles.length > 0) {
		throw new Error(`Invalid subagents config at ${filePath}: unexpected profile key(s): ${extraProfiles.join(", ")}`);
	}

	const profiles = {
		light: parseProfile(filePath, "light", profilesRecord.light),
		standard: parseProfile(filePath, "standard", profilesRecord.standard),
		deep: parseProfile(filePath, "deep", profilesRecord.deep),
	};

	let disabledExtensions: string[] = [];
	if (data.disabledExtensions !== undefined) {
		if (!Array.isArray(data.disabledExtensions)) {
			throw new Error(`Invalid subagents config at ${filePath}: disabledExtensions must be an array of strings`);
		}

		disabledExtensions = data.disabledExtensions.map((value, index) => {
			if (typeof value !== "string" || value.trim() === "") {
				throw new Error(`Invalid subagents config at ${filePath}: disabledExtensions[${index}] must be a non-empty string`);
			}
			return value;
		});
	}

	return {
		sourcePath: filePath,
		profiles,
		disabledExtensions,
	};
}

export function loadSubagentsConfig(cwd: string): SubagentsConfig {
	const projectConfigPath = findProjectConfigPath(cwd);
	const globalConfigPath = path.join(homedir(), ".pi", "agent", "subagents.json");

	const sourcePath = projectConfigPath ?? (fileExists(globalConfigPath) ? globalConfigPath : undefined);
	if (!sourcePath) {
		throw new Error(
			`No subagents config found. Create a project config at .pi/subagents.json or a global config at ${globalConfigPath}.`,
		);
	}

	return validateConfigShape(sourcePath, readJson(sourcePath));
}

export function formatSubagentsConfig(config: SubagentsConfig) {
	const profileLines = REQUIRED_PROFILES.map((name) => {
		const profile = config.profiles[name];
		return `- ${name}: model=${profile.model}, thinking=${profile.thinking}`;
	}).join("\n");

	const disabledLines = config.disabledExtensions.length > 0 ? config.disabledExtensions.map((name) => `- ${name}`).join("\n") : "- (none)";

	return [
		`Source: ${config.sourcePath}`,
		"Profiles:",
		profileLines,
		"Disabled extensions:",
		disabledLines,
	].join("\n");
}
