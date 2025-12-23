import type { Usage } from "@openai/codex-sdk";
import { existsSync, readdirSync, readFileSync, statSync, type Stats } from "fs";
import { join } from "path";
import type { CodexArtifact } from "../../codex/bridge.js";
import type { TransportContext, UsageSummaryData } from "../types.js";

const DEFAULT_MAX_LINES = 30;
const DEFAULT_UPDATE_INTERVAL_MS = 1500;
const MAX_FIELD_VALUE_CHARS = 1000;
const MAX_FIELDS = 20;
const DEFAULT_MAX_LIVE_CHARS = 1800;

export class CodexMessageRenderer {
	private ctx: TransportContext;
	private terminalBuffer: string[] = [];
	private finalTextBuffer = "";
	private artifacts: CodexArtifact[] = [];
	private sessionId: string | null = null;
	private usage: Usage | null = null;
	private maxLines: number;
	private maxLiveChars: number;
	private updateIntervalMs: number;
	private lastUpdate = 0;
	private pendingTimer: NodeJS.Timeout | null = null;
	private flushPromise: Promise<void> = Promise.resolve();
	private completed = false;

	constructor(
		ctx: TransportContext,
		options?: { maxLines?: number; updateIntervalMs?: number; sessionId?: string; maxLiveChars?: number },
	) {
		this.ctx = ctx;
		this.maxLines = options?.maxLines ?? DEFAULT_MAX_LINES;
		this.maxLiveChars = options?.maxLiveChars ?? DEFAULT_MAX_LIVE_CHARS;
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
		const trimmed = normalizeLogLine(line);
		if (!trimmed || this.completed) return;
		const entry = `${formatTimestamp()} > ${trimmed}`;
		this.terminalBuffer.push(entry);
		if (this.terminalBuffer.length > this.maxLines) {
			this.terminalBuffer = this.terminalBuffer.slice(-this.maxLines);
		}
		this.trimToMaxChars();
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

	private trimToMaxChars(): void {
		const safeMax = Math.min(this.maxLiveChars, this.ctx.limits.responseMaxChars - 40);
		let body = this.terminalBuffer.join("\n");
		if (body.length <= safeMax) return;

		while (this.terminalBuffer.length > 0 && body.length > safeMax) {
			this.terminalBuffer.shift();
			body = this.terminalBuffer.join("\n");
		}
		if (body.length > safeMax) {
			const truncated = body.slice(body.length - safeMax);
			const cutIndex = truncated.indexOf("\n");
			body = cutIndex >= 0 ? truncated.slice(cutIndex + 1) : truncated;
			this.terminalBuffer = body.split("\n");
		}
	}

	private async emitReport(): Promise<void> {
		if (this.ctx.sendReport) {
			const fields = this.buildReportFields();
			const footer = this.formatFooter();
			await this.ctx.sendReport("Execution Report", fields, footer);
		}

		const usageSummary = buildUsageSummary(this.usage);
		if (usageSummary && this.ctx.sendUsageSummary) {
			const rateLimits = this.sessionId ? getLatestRateLimits(this.sessionId) : null;
			await this.ctx.sendUsageSummary(usageSummary, {
				title: "Usage Summary",
				fields: buildUsageFields(usageSummary, rateLimits),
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

type RateLimitInfo = {
	primaryUsedPercent?: number;
	secondaryUsedPercent?: number;
	primaryResetsAt?: number;
	secondaryResetsAt?: number;
};

function buildUsageFields(
	usageSummary: UsageSummaryData,
	rateLimits: RateLimitInfo | null,
): Array<{ name: string; value: string; inline?: boolean }> {
	const fields: Array<{ name: string; value: string; inline?: boolean }> = [
		{
			name: "Tokens",
			value: `\`${usageSummary.tokens.input}\` in  \`${usageSummary.tokens.output}\` out`,
			inline: true,
		},
	];

	if (rateLimits) {
		const primary = formatRateLimit("Primary", rateLimits.primaryUsedPercent, rateLimits.primaryResetsAt);
		const secondary = formatRateLimit("Secondary", rateLimits.secondaryUsedPercent, rateLimits.secondaryResetsAt);
		if (primary) fields.push(primary);
		if (secondary) fields.push(secondary);
	}

	return fields;
}

function formatRateLimit(
	label: string,
	usedPercent?: number,
	resetsAt?: number,
): { name: string; value: string; inline?: boolean } | null {
	if (usedPercent === undefined) return null;
	const remaining = Math.max(0, Math.round(100 - usedPercent));
	const resetText = resetsAt ? `, resets in ${formatRelativeDuration(resetsAt)}` : "";
	return {
		name: `${label} Window`,
		value: `\`${usedPercent}%\` used (\`${remaining}%\` remaining)${resetText}`,
		inline: true,
	};
}

function formatRelativeDuration(epochSeconds: number): string {
	const now = Date.now();
	const targetMs = epochSeconds * 1000;
	const diffMs = Math.max(0, targetMs - now);
	const totalMinutes = Math.ceil(diffMs / (60 * 1000));

	const minutesPerDay = 24 * 60;
	const minutesPerHour = 60;
	const days = Math.floor(totalMinutes / minutesPerDay);
	const hours = Math.floor((totalMinutes % minutesPerDay) / minutesPerHour);
	const minutes = totalMinutes % minutesPerHour;

	const parts: string[] = [];
	if (days > 0) parts.push(`${days}d`);
	if (hours > 0) parts.push(`${hours}h`);
	if (minutes > 0 || parts.length === 0) parts.push(`${minutes}m`);

	return parts.join(" ");
}

function getLatestRateLimits(sessionId: string): RateLimitInfo | null {
	const home = process.env.HOME;
	if (!home) return null;
	const sessionsDir = join(home, ".codex", "sessions");
	const sessionFile = findSessionFile(sessionsDir, sessionId);
	if (!sessionFile) return null;

	try {
		const content = readFileSync(sessionFile, "utf-8");
		const lines = content.trim().split("\n");
		for (let i = lines.length - 1; i >= 0; i--) {
			const line = lines[i]?.trim();
			if (!line) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				continue;
			}
			const tokenCount = extractTokenCount(parsed);
			if (tokenCount) return tokenCount;
		}
	} catch {
		return null;
	}

	return null;
}

function findSessionFile(root: string, sessionId: string): string | null {
	if (!existsSync(root)) return null;
	const queue: string[] = [root];
	while (queue.length > 0) {
		const current = queue.shift();
		if (!current) continue;
		let entries: string[];
		try {
			entries = readdirSync(current);
		} catch {
			continue;
		}
		for (const entry of entries) {
			const full = join(current, entry);
			let stats: Stats;
			try {
				stats = statSync(full);
			} catch {
				continue;
			}
			if (stats.isDirectory()) {
				queue.push(full);
				continue;
			}
			if (!entry.endsWith(".jsonl")) continue;
			try {
				const content = readFileSync(full, "utf-8");
				if (content.includes(sessionId)) {
					return full;
				}
			} catch {}
		}
	}
	return null;
}

function extractTokenCount(value: unknown): RateLimitInfo | null {
	if (!value || typeof value !== "object") return null;
	const record = value as {
		type?: string;
		payload?: {
			type?: string;
			rate_limits?: {
				primary?: { used_percent?: number; resets_at?: number };
				secondary?: { used_percent?: number; resets_at?: number };
			};
		};
	};
	if (record.type !== "event_msg") return null;
	if (record.payload?.type !== "token_count") return null;
	const rateLimits = record.payload.rate_limits;
	if (!rateLimits) return null;
	return {
		primaryUsedPercent: rateLimits.primary?.used_percent,
		secondaryUsedPercent: rateLimits.secondary?.used_percent,
		primaryResetsAt: rateLimits.primary?.resets_at,
		secondaryResetsAt: rateLimits.secondary?.resets_at,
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

function normalizeLogLine(line: string): string {
	return line.replace(/\s+/g, " ").trim();
}
