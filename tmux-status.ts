import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";

type UIContext = {
	ui: {
		setStatus(id: string, value: string | undefined): void;
		notify(message: string, level: "info" | "warning" | "error"): void;
		theme: {
			fg(color: string, text: string): string;
		};
	};
};

const TMUX_FIELD_SEPARATOR = "\u001f";
const TMUX_POLL_INTERVAL_MS = 1000;

type TmuxStatus = {
	inTmux: boolean;
	source: "env" | "tty" | "pane-pid" | "none";
	sessionName?: string;
	windowName?: string;
	windowIndex?: string;
	paneIndex?: string;
	paneId?: string;
	panePid?: string;
	paneTty?: string;
};

function trimTrailingNewline(value: string) {
	return value.replace(/\r?\n$/, "");
}

function parseTmuxFields(stdout: string) {
	return trimTrailingNewline(stdout)
		.replace(/\\037/g, TMUX_FIELD_SEPARATOR)
		.split(TMUX_FIELD_SEPARATOR)
		.map((value) => value.trim());
}

function createEmptyTmuxStatus(): TmuxStatus {
	return {
		inTmux: false,
		source: "none",
	};
}

function formatStatusLabel(status: TmuxStatus) {
	if (!status.inTmux) return "tmux unavailable";

	const windowLabel = status.windowIndex ? `${status.windowIndex}:${status.windowName}` : status.windowName;
	return `${status.sessionName} · ${windowLabel} · pane ${status.paneIndex}`;
}

function formatStatusDetails(status: TmuxStatus) {
	if (!status.inTmux) return "Not running inside tmux";

	const parts = [`session ${status.sessionName}`, `window ${status.windowIndex}:${status.windowName}`, `pane ${status.paneIndex}`];
	if (status.paneId) parts.push(status.paneId);
	if (status.paneTty) parts.push(status.paneTty);
	parts.push(`source ${status.source}`);
	return parts.join(" · ");
}

function sameTmuxStatus(a: TmuxStatus, b: TmuxStatus) {
	return (
		a.inTmux === b.inTmux &&
		a.source === b.source &&
		a.sessionName === b.sessionName &&
		a.windowName === b.windowName &&
		a.windowIndex === b.windowIndex &&
		a.paneIndex === b.paneIndex &&
		a.paneId === b.paneId &&
		a.panePid === b.panePid &&
		a.paneTty === b.paneTty
	);
}

async function getTmuxStatusFromEnv(pi: ExtensionAPI): Promise<TmuxStatus | null> {
	if (!process.env.TMUX || !process.env.TMUX_PANE) return null;

	const format = ["#{session_name}", "#{window_name}", "#{window_index}", "#{pane_index}", "#{pane_id}", "#{pane_pid}"].join(
		TMUX_FIELD_SEPARATOR,
	);
	const { stdout, code } = await pi.exec("tmux", ["display-message", "-p", "-t", process.env.TMUX_PANE, format], {
		timeout: 2000,
	});
	if (code !== 0) return null;

	const [sessionName, windowName, windowIndex, paneIndex, paneId, panePid] = parseTmuxFields(stdout);
	if (!sessionName || !windowName || !windowIndex || !paneIndex || !paneId) return null;

	return {
		inTmux: true,
		source: "env",
		sessionName,
		windowName,
		windowIndex,
		paneIndex,
		paneId,
		panePid,
	};
}

type ProcessInfo = {
	pid: string;
	ppid: string;
	tty: string;
};

function normalizeTty(value: string) {
	const tty = value.trim();
	if (!tty || tty === "?" || tty === "??") return undefined;
	return tty.startsWith("/dev/") ? tty.slice("/dev/".length) : tty;
}

async function getProcessChain(pi: ExtensionAPI): Promise<ProcessInfo[]> {
	const { stdout, code } = await pi.exec("ps", ["-axo", "pid=,ppid=,tty="], { timeout: 2000 });
	if (code !== 0) return [];

	const processByPid = new Map<string, ProcessInfo>();
	for (const line of stdout.split(/\r?\n/)) {
		const [pid, ppid, tty] = line.trim().split(/\s+/);
		if (!pid || !ppid) continue;
		processByPid.set(pid, {
			pid,
			ppid,
			tty: normalizeTty(tty ?? "") ?? "",
		});
	}

	const chain: ProcessInfo[] = [];
	let currentPid = String(process.pid);
	const visited = new Set<string>();
	while (currentPid && !visited.has(currentPid)) {
		visited.add(currentPid);
		const info = processByPid.get(currentPid);
		if (!info) break;
		chain.push(info);
		if (!info.ppid || info.ppid === currentPid || info.ppid === "0") break;
		currentPid = info.ppid;
	}

	return chain;
}

async function getTmuxStatusFromTty(pi: ExtensionAPI): Promise<TmuxStatus | null> {
	const processChain = await getProcessChain(pi);
	const candidateTtys = [...new Set(processChain.map((processInfo) => processInfo.tty).filter(Boolean))];
	if (candidateTtys.length === 0) return null;

	const format = ["#{pane_tty}", "#{pane_pid}", "#{session_name}", "#{window_name}", "#{window_index}", "#{pane_index}", "#{pane_id}"].join(
		TMUX_FIELD_SEPARATOR,
	);
	const { stdout, code } = await pi.exec("tmux", ["list-panes", "-a", "-F", format], { timeout: 2000 });
	if (code !== 0) return null;

	const paneLines = stdout.split(/\r?\n/).filter(Boolean);
	for (const candidateTty of candidateTtys) {
		for (const line of paneLines) {
			const [paneTtyRaw, panePid, sessionName, windowName, windowIndex, paneIndex, paneId] = parseTmuxFields(line);
			const paneTty = normalizeTty(paneTtyRaw);
			if (
				paneTty !== candidateTty ||
				!sessionName ||
				!windowName ||
				!windowIndex ||
				!paneIndex ||
				!paneId
			) {
				continue;
			}
			return {
				inTmux: true,
				source: "tty",
				sessionName,
				windowName,
				windowIndex,
				paneIndex,
				paneId,
				panePid,
				paneTty: paneTtyRaw,
			};
		}
	}

	return null;
}

async function getTmuxStatusFromPanePid(pi: ExtensionAPI): Promise<TmuxStatus | null> {
	const processChain = await getProcessChain(pi);
	if (processChain.length === 0) return null;

	const candidatePids = processChain.map((processInfo) => processInfo.pid);
	const format = ["#{pane_pid}", "#{pane_tty}", "#{session_name}", "#{window_name}", "#{window_index}", "#{pane_index}", "#{pane_id}"].join(
		TMUX_FIELD_SEPARATOR,
	);
	const { stdout, code } = await pi.exec("tmux", ["list-panes", "-a", "-F", format], { timeout: 2000 });
	if (code !== 0) return null;

	const paneLines = stdout.split(/\r?\n/).filter(Boolean);
	for (const candidatePid of candidatePids) {
		for (const line of paneLines) {
			const [panePid, paneTty, sessionName, windowName, windowIndex, paneIndex, paneId] = parseTmuxFields(line);
			if (panePid !== candidatePid || !sessionName || !windowName || !windowIndex || !paneIndex || !paneId) continue;
			return {
				inTmux: true,
				source: "pane-pid",
				sessionName,
				windowName,
				windowIndex,
				paneIndex,
				paneId,
				panePid,
				paneTty,
			};
		}
	}

	return null;
}

async function detectTmuxStatus(pi: ExtensionAPI): Promise<TmuxStatus> {
	return (
		(await getTmuxStatusFromEnv(pi)) ?? (await getTmuxStatusFromTty(pi)) ?? (await getTmuxStatusFromPanePid(pi)) ?? createEmptyTmuxStatus()
	);
}

async function buildTmuxDebugReport(pi: ExtensionAPI): Promise<string> {
	const processChain = await getProcessChain(pi);
	const candidateTtys = [...new Set(processChain.map((processInfo) => processInfo.tty).filter(Boolean))];
	const candidatePids = processChain.map((processInfo) => processInfo.pid);

	const envStatus = await getTmuxStatusFromEnv(pi);
	const ttyStatus = await getTmuxStatusFromTty(pi);
	const panePidStatus = await getTmuxStatusFromPanePid(pi);
	const finalStatus = envStatus ?? ttyStatus ?? panePidStatus ?? createEmptyTmuxStatus();

	const tmuxPaneFormat = [
		"#{pane_tty}",
		"#{pane_pid}",
		"#{session_name}",
		"#{window_name}",
		"#{window_index}",
		"#{pane_index}",
		"#{pane_id}",
	].join(TMUX_FIELD_SEPARATOR);
	const paneListResult = await pi.exec("tmux", ["list-panes", "-a", "-F", tmuxPaneFormat], { timeout: 2000 });
	const paneLines = paneListResult.stdout
		.split(/\r?\n/)
		.filter(Boolean)
		.slice(0, 12)
		.map((line) => parseTmuxFields(line).join(" | "));

	const envProbeResult =
		process.env.TMUX_PANE && process.env.TMUX
			? await pi.exec(
					"tmux",
					[
						"display-message",
						"-p",
						"-t",
						process.env.TMUX_PANE,
						["#{session_name}", "#{window_name}", "#{window_index}", "#{pane_index}", "#{pane_id}", "#{pane_pid}"].join(
							TMUX_FIELD_SEPARATOR,
						),
					],
					{ timeout: 2000 },
				)
			: null;

	const lines = [
		"tmux debug",
		`pid: ${process.pid}`,
		`TMUX: ${process.env.TMUX ?? "<unset>"}`,
		`TMUX_PANE: ${process.env.TMUX_PANE ?? "<unset>"}`,
		`candidate ttys: ${candidateTtys.length > 0 ? candidateTtys.join(", ") : "<none>"}`,
		`candidate pids: ${candidatePids.length > 0 ? candidatePids.join(", ") : "<none>"}`,
		`env match: ${envStatus ? formatStatusDetails(envStatus) : "no"}`,
		`tty match: ${ttyStatus ? formatStatusDetails(ttyStatus) : "no"}`,
		`pane-pid match: ${panePidStatus ? formatStatusDetails(panePidStatus) : "no"}`,
		`final: ${formatStatusDetails(finalStatus)}`,
		"",
		"process chain:",
		...(processChain.length > 0
			? processChain.map((processInfo) => `- pid ${processInfo.pid} ppid ${processInfo.ppid} tty ${processInfo.tty || "<none>"}`)
			: ["- <empty>"]),
		"",
		"env probe:",
		...(envProbeResult
			? [
				`- code ${envProbeResult.code}`,
				`- stdout ${trimTrailingNewline(envProbeResult.stdout) || "<empty>"}`,
				`- stderr ${trimTrailingNewline(envProbeResult.stderr) || "<empty>"}`,
			]
			: ["- skipped (TMUX/TMUX_PANE missing)"]),
		"",
		"tmux list-panes sample:",
		...(paneListResult.code === 0
			? paneLines.length > 0
				? paneLines.map((line) => `- ${line}`)
				: ["- <empty>"]
			: [
				`- failed with code ${paneListResult.code}`,
				`- stderr ${trimTrailingNewline(paneListResult.stderr) || "<empty>"}`,
			]),
	];

	return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
	let currentCtx: UIContext | undefined;
	let pollId: ReturnType<typeof setInterval> | undefined;
	let displayEnabled = false;
	let currentStatus = createEmptyTmuxStatus();
	let refreshInFlight: Promise<void> | undefined;

	function emitTmuxStatus() {
		pi.events.emit("tmux-status:changed", currentStatus);
	}

	function renderStatus(ctx: UIContext) {
		if (!displayEnabled) {
			ctx.ui.setStatus("tmux-status", undefined);
			return;
		}

		ctx.ui.setStatus(
			"tmux-status",
			currentStatus.inTmux
				? ctx.ui.theme.fg("accent", `● ${formatStatusLabel(currentStatus)}`)
				: ctx.ui.theme.fg("dim", "○ tmux unavailable"),
		);
	}

	async function refreshTmuxStatus(forceEmit = false) {
		if (refreshInFlight) {
			await refreshInFlight;
			if (forceEmit) {
				emitTmuxStatus();
				if (currentCtx) renderStatus(currentCtx);
			}
			return;
		}

		refreshInFlight = (async () => {
			const nextStatus = await detectTmuxStatus(pi);
			const changed = !sameTmuxStatus(currentStatus, nextStatus);
			currentStatus = nextStatus;

			if (forceEmit || changed) {
				emitTmuxStatus();
			}
			if (currentCtx && (displayEnabled || forceEmit || changed)) {
				renderStatus(currentCtx);
			}
		})();

		try {
			await refreshInFlight;
		} finally {
			refreshInFlight = undefined;
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.hasUI) {
			currentCtx = ctx as UIContext;
		}

		await refreshTmuxStatus(true);

		if (pollId) clearInterval(pollId);
		pollId = setInterval(() => {
			void refreshTmuxStatus();
		}, TMUX_POLL_INTERVAL_MS);
		if (currentCtx) renderStatus(currentCtx);
	});

	pi.registerCommand("tmux", {
		description: "Show or hide tmux status: /tmux on | off",
		handler: async (args, ctx) => {
			currentCtx = ctx as UIContext;
			const command = args.trim().toLowerCase();

			if (command === "on") {
				displayEnabled = true;
				await refreshTmuxStatus(true);
				renderStatus(currentCtx);
				ctx.ui.notify("Tmux status display enabled", "info");
				return;
			}

			if (command === "off") {
				displayEnabled = false;
				renderStatus(currentCtx);
				ctx.ui.notify("Tmux status display disabled", "info");
				return;
			}

			ctx.ui.notify("Usage: /tmux on | off", "warning");
		},
	});

	pi.registerCommand("tmux-status", {
		description: "Show the current tmux session, window, and pane",
		handler: async (_args, ctx) => {
			currentCtx = ctx as UIContext;
			await refreshTmuxStatus(true);
			ctx.ui.notify(formatStatusDetails(currentStatus), currentStatus.inTmux ? "info" : "warning");
		},
	});

	pi.registerCommand("tmux-debug", {
		description: "Show tmux detection diagnostics",
		handler: async (_args, ctx) => {
			currentCtx = ctx as UIContext;
			const report = await buildTmuxDebugReport(pi);
			ctx.ui.notify(report, currentStatus.inTmux ? "info" : "warning");
		},
	});

	pi.registerTool({
		name: "get_tmux_status",
		label: "Get Tmux Status",
		description: "Return the current tmux session, window, and pane for this OMP process",
		parameters: Type.Object({}),
		async execute() {
			await refreshTmuxStatus(true);
			return {
				content: [{ type: "text", text: formatStatusDetails(currentStatus) }],
				details: currentStatus,
			};
		},
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		if (pollId) clearInterval(pollId);
		pollId = undefined;
		refreshInFlight = undefined;
		currentStatus = createEmptyTmuxStatus();
		emitTmuxStatus();
		currentCtx = undefined;
		if (ctx.hasUI) {
			ctx.ui.setStatus("tmux-status", undefined);
		}
	});
}
