import type { ProfileName, ThinkingLevel } from "./config";
import type { SubagentRunStatus } from "./runner";

export type SubagentProgressStatus = "starting" | "running" | "thinking" | "finishing" | SubagentRunStatus;

export type SubagentProgressSnapshot = {
	status: SubagentProgressStatus;
	actions: string[];
	preview?: string;
};

export type ParsedSubagentOutput = {
	status: SubagentRunStatus;
	rawOutput: string;
	content: string;
	summary?: string;
	error?: string;
	lastActions: string[];
	filesChanged: string[];
	notes?: string;
	structured: boolean;
};

export type SubagentToolDetails = {
	profile: ProfileName;
	model: string;
	thinking: ThinkingLevel;
	cwd: string;
	task: string;
	status: SubagentProgressStatus;
	filesChanged: string[];
	lastActions: string[];
	actions: string[];
	preview?: string;
	summary?: string;
	error?: string;
	notes?: string;
	structured: boolean;
	rawOutput?: string;
	exitCode?: number;
	killed?: boolean;
};
