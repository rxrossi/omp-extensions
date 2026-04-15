import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";

function escapeAppleScriptString(value: string) {
	return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function parseQuotedArgs(args: string) {
	const matches = [...args.matchAll(/"((?:\\.|[^"\\])*)"/g)].map((match) => match[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\"));
	if (matches.length < 2) return null;
	return { title: matches[0], body: matches[1] };
}

async function sendNotification(pi: ExtensionAPI, title: string, body: string) {
	const script = `display notification "${escapeAppleScriptString(body)}" with title "${escapeAppleScriptString(title)}"`;
	await pi.exec("osascript", ["-e", script]);
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("notify-test", {
		description: "Show a test macOS notification",
		handler: async (_args, ctx) => {
			await sendNotification(pi, "Pi", "Test notification");
			ctx.ui.notify("Sent macOS test notification", "info");
		},
	});

	pi.registerCommand("notify", {
		description: 'Send a macOS notification: /notify "title" "body"',
		handler: async (args, ctx) => {
			const parsed = parseQuotedArgs(args);
			if (!parsed) {
				ctx.ui.notify('Usage: /notify "title" "body"', "warning");
				return;
			}

			await sendNotification(pi, parsed.title, parsed.body);
			ctx.ui.notify("Sent macOS notification", "info");
		},
	});

	pi.registerTool({
		name: "send_macos_notification",
		label: "Send macOS Notification",
		description: "Send a native macOS notification with a title and body",
		parameters: Type.Object({
			title: Type.String({ description: "Notification title" }),
			body: Type.String({ description: "Notification body" }),
		}),
		async execute(_toolCallId, params) {
			await sendNotification(pi, params.title, params.body);
			return {
				content: [{ type: "text", text: `Sent macOS notification: ${params.title}` }],
				details: {
					title: params.title,
					body: params.body,
				},
			};
		},
	});
}
