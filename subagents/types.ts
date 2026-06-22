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
	logPath?: string;
	exitCode?: number;
	killed?: boolean;
};

export type ParallelSubagentRunStatus = "completed" | "partial_failed" | "failed";
export type ParallelSubagentJobStatus = "queued" | "running" | SubagentRunStatus;
export type ParallelSubagentProgressStatus = "starting" | "running" | ParallelSubagentRunStatus;

export type ParallelSubagentJob = {
	profile: ProfileName;
	task: string;
	label?: string;
};

export type ParallelSubagentError = {
	index: number;
	label?: string;
	profile: ProfileName;
	error: string;
};

export type ParallelSubagentJobResult = {
	index: number;
	label?: string;
	profile: ProfileName;
	task: string;
	status: SubagentRunStatus;
	summary?: string;
	error?: string;
	lastActions: string[];
	filesChanged: string[];
	notes?: string;
	rawOutput?: string;
	logPath?: string;
	structured: boolean;
};

export type ParallelProgressJobSnapshot = {
	index: number;
	label?: string;
	profile: ProfileName;
	task: string;
	status: ParallelSubagentJobStatus;
	preview?: string;
	summary?: string;
	error?: string;
	filesChanged: string[];
	lastActions: string[];
	logPath?: string;
};

export type ParallelProgressSnapshot = {
	status: ParallelSubagentProgressStatus;
	queued: number;
	running: number;
	completed: number;
	failed: number;
	jobs: ParallelProgressJobSnapshot[];
	summary?: string;
	filesChanged: string[];
	errors: ParallelSubagentError[];
};

export type ParallelSubagentRunResult = {
	status: ParallelSubagentRunStatus;
	cwd: string;
	jobs: ParallelSubagentJobResult[];
	summary: string;
	filesChanged: string[];
	errors: ParallelSubagentError[];
	progress: ParallelProgressSnapshot;
};

export type ParallelSubagentToolDetails = {
	cwd: string;
	status: ParallelSubagentProgressStatus;
	queued: number;
	running: number;
	completed: number;
	failed: number;
	jobs: ParallelProgressJobSnapshot[];
	summary?: string;
	filesChanged: string[];
	errors: ParallelSubagentError[];
};
