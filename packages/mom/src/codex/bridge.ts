import { Codex, type Input, type ThreadEvent, type ThreadOptions, type Usage } from "@openai/codex-sdk";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { loadCodexAuthSession } from "./auth-loader.js";

export interface CodexArtifact {
	type: "diff" | "cmd";
	title: string;
	content: string;
}

export interface CodexRunSummary {
	sessionId: string;
	finalText: string;
	usage: Usage | null;
	artifacts: CodexArtifact[];
}

export interface CodexBridgeCallbacks {
	onLog?: (line: string) => void;
	onArtifact?: (artifact: CodexArtifact) => void;
	onFinalText?: (text: string) => void;
	onUsage?: (usage: Usage | null) => void;
	onSession?: (sessionId: string) => void;
}

export interface CodexBridgeOptions {
	workingDir: string;
	workingDirectory?: string;
	sandboxMode?: ThreadOptions["sandboxMode"];
	approvalPolicy?: ThreadOptions["approvalPolicy"];
	additionalDirectories?: string[];
	model?: ThreadOptions["model"];
	networkAccessEnabled?: ThreadOptions["networkAccessEnabled"];
	webSearchEnabled?: ThreadOptions["webSearchEnabled"];
}

interface CliSessionState {
	provider: "codex";
	sessionId: string;
	bootstrapped: boolean;
}

export class CodexBridge {
	private channelDir: string;
	private options: CodexBridgeOptions;
	private codex: Codex;

	constructor(channelDir: string, options: CodexBridgeOptions) {
		this.channelDir = channelDir;
		this.options = options;
		const auth = loadCodexAuthSession();
		this.codex = new Codex({ env: auth.env });
	}

	async run(input: Input, callbacks: CodexBridgeCallbacks, signal?: AbortSignal): Promise<CodexRunSummary> {
		const threadOptions: ThreadOptions = {
			model: this.options.model,
			sandboxMode: this.options.sandboxMode ?? "danger-full-access",
			workingDirectory: this.options.workingDirectory ?? this.options.workingDir,
			skipGitRepoCheck: true,
			approvalPolicy: this.options.approvalPolicy ?? "never",
			additionalDirectories: this.options.additionalDirectories,
			networkAccessEnabled: this.options.networkAccessEnabled ?? true,
			webSearchEnabled: this.options.webSearchEnabled ?? false,
		};

		const sessionPath = join(this.channelDir, "cli-session.json");
		const existingSession = loadSessionState(sessionPath);
		const thread = existingSession
			? this.codex.resumeThread(existingSession.sessionId, threadOptions)
			: this.codex.startThread(threadOptions);

		const { events } = await thread.runStreamed(input, { signal });
		const artifacts: CodexArtifact[] = [];
		const seenCommands = new Set<string>();
		const completedCommands = new Set<string>();
		const reasoningCache = new Map<string, string>();
		let usage: Usage | null = null;
		let finalText = "";
		let sessionId = existingSession?.sessionId;

		for await (const event of events) {
			handleThreadEvent(event, {
				onSession: (id) => {
					if (!sessionId) {
						sessionId = id;
						saveSessionState(sessionPath, { provider: "codex", sessionId: id, bootstrapped: true });
					}
					callbacks.onSession?.(id);
				},
				onUsage: (value) => {
					usage = value;
					callbacks.onUsage?.(usage);
				},
				onLog: callbacks.onLog,
				onFinalText: (text) => {
					finalText = text;
					callbacks.onFinalText?.(text);
				},
				onArtifact: (artifact) => {
					artifacts.push(artifact);
					callbacks.onArtifact?.(artifact);
				},
				seenCommands,
				completedCommands,
				reasoningCache,
			});
		}

		if (!sessionId) {
			throw new Error("Codex session did not return a thread id");
		}

		return { sessionId, finalText, usage, artifacts };
	}
}

function handleThreadEvent(
	event: ThreadEvent,
	state: {
		onSession: (id: string) => void;
		onUsage: (usage: Usage | null) => void;
		onLog?: (line: string) => void;
		onFinalText?: (text: string) => void;
		onArtifact?: (artifact: CodexArtifact) => void;
		seenCommands: Set<string>;
		completedCommands: Set<string>;
		reasoningCache: Map<string, string>;
	},
): void {
	switch (event.type) {
		case "thread.started": {
			state.onSession(event.thread_id);
			return;
		}
		case "turn.completed": {
			state.onUsage(event.usage);
			return;
		}
		case "turn.failed": {
			throw new Error(event.error.message);
		}
		case "error": {
			throw new Error(event.message);
		}
		case "item.started":
		case "item.updated":
		case "item.completed": {
			const item = event.item;
			if (item.type === "reasoning") {
				emitReasoning(item.id, item.text, state.reasoningCache, state.onLog);
				return;
			}
			if (item.type === "command_execution") {
				if (!state.seenCommands.has(item.id)) {
					state.seenCommands.add(item.id);
					state.onLog?.(item.command);
				}
				if (item.status === "completed" && !state.completedCommands.has(item.id)) {
					state.completedCommands.add(item.id);
					state.onArtifact?.({
						type: "cmd",
						title: item.command,
						content: item.aggregated_output ?? "",
					});
				}
				if (item.status === "failed" && !state.completedCommands.has(item.id)) {
					state.completedCommands.add(item.id);
					state.onArtifact?.({
						type: "cmd",
						title: `${item.command} (failed)`,
						content: item.aggregated_output ?? "",
					});
				}
				return;
			}
			if (item.type === "file_change" && item.status === "completed") {
				for (const change of item.changes) {
					state.onArtifact?.({
						type: "diff",
						title: `${change.kind.toUpperCase()} ${change.path}`,
						content: `${change.kind.toUpperCase()} ${change.path}`,
					});
				}
				return;
			}
			if (item.type === "agent_message") {
				state.onFinalText?.(item.text);
			}
		}
	}
}

function emitReasoning(id: string, text: string, cache: Map<string, string>, onLog?: (line: string) => void): void {
	if (!onLog) return;
	const previous = cache.get(id) ?? "";
	if (previous === text) return;
	cache.set(id, text);
	if (text.startsWith(previous)) {
		const delta = text.slice(previous.length);
		for (const line of delta.split(/\r?\n/)) {
			if (line.trim()) onLog(line.trim());
		}
		return;
	}
	for (const line of text.split(/\r?\n/)) {
		if (line.trim()) onLog(line.trim());
	}
}

function loadSessionState(path: string): CliSessionState | null {
	if (!existsSync(path)) return null;
	try {
		const raw = readFileSync(path, "utf-8");
		const parsed = JSON.parse(raw) as CliSessionState;
		if (!parsed || parsed.provider !== "codex" || !parsed.sessionId) return null;
		return parsed;
	} catch {
		return null;
	}
}

function saveSessionState(path: string, state: CliSessionState): void {
	const dir = dirname(path);
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true });
	}
	writeFileSync(path, JSON.stringify(state, null, 2), "utf-8");
}
