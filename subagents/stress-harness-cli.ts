import { parseStressHarnessArgs, runStressHarness } from "./stress-harness";

try {
	for (const line of runStressHarness(parseStressHarnessArgs(process.argv.slice(2)))) {
		console.log(line);
	}
} catch (error) {
	console.error("subagents stress harness: FAIL");
	console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
	process.exitCode = 1;
}
