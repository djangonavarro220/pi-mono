import { join } from "path";
import type { AgentRunner } from "../agent.js";
import { CodexMessageRenderer } from "../transport/discord/codex-message-renderer.js";
import type { TransportContext } from "../transport/types.js";
import { CodexBridge } from "./bridge.js";

export interface CodexRunnerOptions {
	workingDir: string;
}

const runnerCache = new Map<string, AgentRunner>();

export function getOrCreateCodexRunner(runnerKey: string, options: CodexRunnerOptions): AgentRunner {
	const existing = runnerCache.get(runnerKey);
	if (existing) return existing;
	const runner = createCodexRunner(options);
	runnerCache.set(runnerKey, runner);
	return runner;
}

function createCodexRunner(options: CodexRunnerOptions): AgentRunner {
	let abortController: AbortController | null = null;

	return {
		async run(ctx: TransportContext): Promise<{ stopReason: string; errorMessage?: string }> {
			abortController = new AbortController();
			await ctx.setTyping(true);

			const renderer = new CodexMessageRenderer(ctx);
			const bridge = new CodexBridge(ctx.channelDir, {
				workingDir: options.workingDir,
				workingDirectory: options.workingDir,
				additionalDirectories: [ctx.channelDir],
			});

			try {
				const input = buildInput(ctx);
				const result = await bridge.run(
					input,
					{
						onLog: (line) => renderer.appendLog(line),
						onArtifact: (artifact) => renderer.addArtifact(artifact),
						onFinalText: (text) => renderer.setFinalText(text),
						onUsage: (usage) => renderer.setUsage(usage),
						onSession: (sessionId) => renderer.setSessionId(sessionId),
					},
					abortController.signal,
				);

				renderer.setFinalText(result.finalText);
				renderer.setUsage(result.usage);
				renderer.setSessionId(result.sessionId);
				await renderer.complete();
				return { stopReason: "stop" };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				await ctx.send("details", ctx.formatting.italic(`Error: ${message}`), { log: false });
				await ctx.replaceResponse(ctx.formatting.italic("Sorry, something went wrong."));
				return { stopReason: "error", errorMessage: message };
			} finally {
				abortController = null;
			}
		},

		abort(): void {
			if (abortController) {
				abortController.abort();
			}
		},
	};
}

function buildInput(
	ctx: TransportContext,
): string | Array<{ type: "text"; text: string } | { type: "local_image"; path: string }> {
	const attachments = ctx.message.attachments ?? [];
	const imageInputs = attachments
		.map((attachment) => join(ctx.workingDir, attachment.local))
		.filter((path) => isImagePath(path))
		.map((path) => ({ type: "local_image" as const, path }));

	if (imageInputs.length === 0) {
		return ctx.message.text;
	}

	return [{ type: "text", text: ctx.message.text }, ...imageInputs];
}

function isImagePath(path: string): boolean {
	const ext = path.toLowerCase().split(".").pop();
	return ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "gif" || ext === "webp";
}
