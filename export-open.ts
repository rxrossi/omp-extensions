import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

function run(command: string, args: string[], cwd: string): Promise<void> {
	return new Promise((resolveRun, reject) => {
		const child = spawn(command, args, { cwd, stdio: "ignore" });
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) resolveRun();
			else reject(new Error(`${command} exited with code ${code}`));
		});
	});
}

function defaultExportPath(): string {
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	return join(tmpdir(), `omp-export-${stamp()}.html`);
}

async function exportAndOpen(args: string, ctx: ExtensionCommandContext): Promise<void> {
	await ctx.waitForIdle();

	const sessionFile = ctx.sessionManager.getSessionFile();
	if (!sessionFile) {
		ctx.ui.notify("No session file to export", "error");
		return;
	}

	const requestedPath = args.trim();
	const outputPath = requestedPath
		? isAbsolute(requestedPath)
			? requestedPath
			: resolve(ctx.cwd, requestedPath)
		: defaultExportPath();

	ctx.ui.notify(`Exporting session to ${outputPath}`, "info");
	await run(process.execPath, [process.argv[1], "--export", sessionFile, outputPath], ctx.cwd);

	const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
	const openerArgs = process.platform === "win32" ? ["/c", "start", "", outputPath] : [outputPath];
	await run(opener, openerArgs, ctx.cwd);

	ctx.ui.notify(`Opened export: ${outputPath}`, "info");
}

export default function (pi: ExtensionAPI) {
	const command = {
		description: "Export current session to HTML and open it",
		argumentHint: "[file.html]",
		handler: exportAndOpen,
	};

	pi.registerCommand("export-open", command);
}
