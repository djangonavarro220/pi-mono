import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";

export interface CodexAuthSession {
	path: string;
	data: Record<string, unknown>;
	env: Record<string, string>;
}

function buildEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (typeof value === "string") env[key] = value;
	}
	if (!env.HOME) env.HOME = homedir();
	return env;
}

export function loadCodexAuthSession(): CodexAuthSession {
	const home = homedir();
	const candidates: string[] = [];
	const xdgConfigHome = process.env.XDG_CONFIG_HOME;

	if (xdgConfigHome) {
		candidates.push(join(xdgConfigHome, "codex", "auth.json"));
	}

	candidates.push(join(home, ".config", "codex", "auth.json"));
	candidates.push(join(home, ".codex", "auth.json"));
	candidates.push(join(home, ".codex", "session.json"));

	for (const path of candidates) {
		if (!existsSync(path)) continue;
		try {
			const raw = readFileSync(path, "utf-8");
			const parsed = JSON.parse(raw) as Record<string, unknown>;
			return { path, data: parsed, env: buildEnv() };
		} catch (error) {
			throw new Error(
				`Codex CLI session file is unreadable: ${path} (${error instanceof Error ? error.message : String(error)})`,
			);
		}
	}

	throw new Error("No Codex CLI session found. Run 'codex login' on host.");
}
