import type { Usage } from "@openai/codex-sdk";
import type { CodexArtifact } from "../../codex/bridge.js";
import type { TransportContext, UsageSummaryData } from "../types.js";

const DEFAULT_MAX_LINES = 30;
const DEFAULT_UPDATE_INTERVAL_MS = 1500;
const MAX_FIELD_VALUE_CHARS = 1000;
const MAX_FIELDS = 20;

export class CodexMessageRenderer {
	private ctx: TransportContext;
	private terminalBuffer: string[] = [];
	private finalTextBuffer = "";
	private artifacts: CodexArtifact[] = [];
	private sessionId: string | null = null;
	private usage: Usage | null = null;
	private maxLines: number;
	private updateIntervalMs: number;
	private lastUpdate = 0;
	private pendingTimer: NodeJS.Timeout | null = null;
	private flushPromise: Promise<void> = Promise.resolve();
	private completed = false;

	constructor(ctx: TransportContext, options?: { maxLines?: number; updateIntervalMs?: number; sessionId?: string }) {
		this.ctx = ctx;
		this.maxLines = options?.maxLines ?? DEFAULT_MAX_LINES;
		this.updateIntervalMs = options?.updateIntervalMs ?? DEFAULT_UPDATE_INTERVAL_MS;
		this.sessionId = options?.sessionId ?? null;
	}

	setSessionId(sessionId: string): void {
		this.sessionId = sessionId;
	}

	setUsage(usage: Usage | null): void {
		this.usage = usage;
	}

	appendLog(line: string): void {
		const trimmed = line.trim();
		if (!trimmed || this.completed) return;
		const entry = `${formatTimestamp()} > ${trimmed}`;
		this.terminalBuffer.push(entry);
		if (this.terminalBuffer.length > this.maxLines) {
			this.terminalBuffer = this.terminalBuffer.slice(-this.maxLines);
		}
		this.scheduleFlush();
	}

	addArtifact(artifact: CodexArtifact): void {
		this.artifacts.push(artifact);
	}

	setFinalText(text: string): void {
		this.finalTextBuffer = text;
	}

	async complete(): Promise<void> {
		this.completed = true;
		await this.flushPromise;
		if (this.pendingTimer) {
			clearTimeout(this.pendingTimer);
			this.pendingTimer = null;
		}

		const finalText = this.finalTextBuffer.trim() || "No response produced.";
		await this.ctx.replaceResponse(finalText);
		await this.emitReport();
	}

	private scheduleFlush(): void {
		if (this.pendingTimer) return;
		const delay = Math.max(0, this.updateIntervalMs - (Date.now() - this.lastUpdate));
		this.pendingTimer = setTimeout(() => {
			this.pendingTimer = null;
			this.queueFlush();
		}, delay);
	}

	private queueFlush(): void {
		this.flushPromise = this.flushPromise
			.then(async () => {
				if (this.completed) return;
				const content = this.renderTerminal();
				await this.ctx.replaceResponse(content);
				this.lastUpdate = Date.now();
			})
			.catch(() => {
				// ignore renderer errors
			});
	}

	private renderTerminal(): string {
		const body = this.terminalBuffer.join("\n");
		return this.ctx.formatting.codeBlock(body || "Waiting for Codex output...");
	}

	private async emitReport(): Promise<void> {
		if (this.ctx.sendReport) {
			const fields = this.buildReportFields();
			const footer = this.formatFooter();
			await this.ctx.sendReport("Execution Report", fields, footer);
		}

		const usageSummary = buildUsageSummary(this.usage);
		if (usageSummary && this.ctx.sendUsageSummary) {
			await this.ctx.sendUsageSummary(usageSummary, {
				title: "Usage Summary",
				fields: [
					{
						name: "Tokens",
						value: `\`${usageSummary.tokens.input}\` in  \`${usageSummary.tokens.output}\` out`,
						inline: true,
					},
				],
			});
		}
	}

	private buildReportFields(): Array<{ name: string; value: string }> {
		const fields: Array<{ name: string; value: string }> = [];
		for (const artifact of this.artifacts.slice(0, MAX_FIELDS)) {
			const label = artifact.type === "diff" ? "File Update" : "Command Output";
			const codeLang = artifact.type === "diff" ? "diff" : "bash";
			fields.push({
				name: truncate(artifact.title, 250),
				value: wrapCode(codeLang, truncate(artifact.content, MAX_FIELD_VALUE_CHARS)),
			});
			if (fields.length >= MAX_FIELDS) break;
		}
		if (fields.length === 0) {
			fields.push({ name: "Artifacts", value: "No file changes or command outputs reported." });
		}
		return fields;
	}

	private formatFooter(): string | undefined {
		const tokens = this.usage ? `Tokens: ${this.usage.input_tokens} in / ${this.usage.output_tokens} out` : undefined;
		const session = this.sessionId ? `Session: ${this.sessionId}` : undefined;
		return [tokens, session].filter(Boolean).join(" | ") || undefined;
	}
}

function buildUsageSummary(usage: Usage | null): UsageSummaryData | null {
	if (!usage) return null;
	return {
		tokens: { input: usage.input_tokens, output: usage.output_tokens },
		cache: { read: usage.cached_input_tokens, write: 0 },
		context: { used: 0, max: 0, percent: "0.0%" },
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function formatTimestamp(): string {
	const now = new Date();
	const pad = (value: number) => value.toString().padStart(2, "0");
	return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

function wrapCode(language: string, text: string): string {
	return `\`\`\`${language}\n${text}\n\`\`\``;
}

function truncate(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return text.slice(0, maxChars - 3) + "...";
}
