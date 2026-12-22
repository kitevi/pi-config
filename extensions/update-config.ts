/**
 * /update-config: brings this checkout of pi-config to the latest commit on `origin/main`, reconciles `~/.pi/agent/`,
 * removes what the repo has dropped, reloads pi, and lists the removals in the chat.
 *
 * Removal compares what is installed with the repo and keeps no record of its own. `bootstrap.mjs` only installs, so
 * `npm run setup` on a local edit never uninstalls a package.
 *
 * When pi starts in the TUI, it also checks whether `origin/main` has a commit the checkout lacks and says so in the
 * chat. The check only reads, so a session can test local edits or an older commit undisturbed. Both notices are UI
 * notifications: the model never sees them, and no session stores them, so a resumed one cannot repeat them.
 */
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { readdir, readFile, readlink, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const NOTICE = "pi-config is out of date. Run /update-config to get the latest commit and reload pi.";
const TIMEOUT_MS = 60_000;

const execFileAsync = promisify(execFile);

export default function updateConfig(pi: ExtensionAPI): void {
	// Reconciliation installs this file as a symlink into the checkout.
	registerUpdateConfig(pi, dirname(dirname(realpathSync(fileURLToPath(import.meta.url)))));
}

/** `agentDir` is the directory `bootstrap.mjs` installs to, whichever one this pi session uses. */
export function registerUpdateConfig(pi: ExtensionAPI, checkout: string, agentDir = join(homedir(), ".pi", "agent")): void {
	pi.on("session_start", (event, ctx) => {
		if (event.reason !== "startup" || ctx.mode !== "tui") return;
		// Not awaited: a slow network must not hold up the session. A check that fails, as when offline, says nothing.
		void isBehind(checkout)
			.then((behind) => {
				if (behind) ctx.ui.notify(NOTICE, "warning");
			})
			.catch(() => undefined);
	});

	pi.registerCommand("update-config", {
		description: "Update pi-config to its latest commit and reload pi",
		handler: async (_args, ctx) => {
			// Kept for after the reload, when `ctx` throws.
			const { ui } = ctx;
			ui.notify("Updating pi-config...", "info");
			await ctx.waitForIdle();
			let removals: string[];
			try {
				// Only a fast-forward, so git refuses instead of touching local work. Without --no-rebase, a
				// `pull.rebase` setting makes it refuse any local edit, even to files the update leaves alone.
				await run(checkout, "git", "pull", "--no-rebase", "--ff-only", "origin", "main");
				const output = await run(checkout, "node", "bootstrap.mjs");
				// Reconciliation removes the links of dropped extensions itself.
				removals = output.split("\n").filter((line) => line.startsWith("removed "));
			} catch (error) {
				ui.notify(`Could not update pi-config. ${error instanceof Error ? error.message : String(error)}`, "error");
				return;
			}
			removals.push(...(await removeDropped(checkout, agentDir)));
			// A reload alone reads models.json too late for the model in use.
			await ctx.modelRegistry.refresh({ allowNetwork: false });
			await ctx.reload();
			// Not sooner: the reload clears the chat.
			if (removals.length > 0) ui.notify(`No longer in pi-config:\n${removals.join("\n")}`, "info");
		},
	});
}

/**
 * Whether `origin/main` has a commit the checkout lacks. It asks the remote instead of fetching: a fetch in the
 * background moves the local `origin/main`, which `git push --force-with-lease` trusts to be what the user last saw.
 */
export async function isBehind(checkout: string): Promise<boolean> {
	const [latest = ""] = (await run(checkout, "git", "ls-remote", "--exit-code", "origin", "refs/heads/main")).split("\t");
	// Fails as well for a commit the checkout has never fetched.
	return run(checkout, "git", "merge-base", "--is-ancestor", latest, "HEAD").then(
		() => false,
		() => true,
	);
}

/** Removes what is installed but no longer in the repo, and returns a line for each removal or failure. */
async function removeDropped(checkout: string, agentDir: string): Promise<string[]> {
	const lines: string[] = [];
	try {
		// Read first: without a readable settings.json, every package would look dropped.
		const settings = JSON.parse(await readFile(join(checkout, "settings.json"), "utf8")) as Settings;
		for (const { source, path } of await undeclaredPackages(settings, agentDir)) {
			// pi exits with 1 even after uninstalling a package its settings no longer list, so the files decide.
			const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
			await execFileAsync("pi", ["remove", source], { cwd: checkout, env, timeout: TIMEOUT_MS }).catch(() => undefined);
			lines.push(existsSync(path) ? `could not remove package ${source}` : `removed package ${source}`);
		}
		for (const path of await droppedPaths(checkout, agentDir)) {
			await rm(path);
			lines.push(`removed ${path}`);
		}
	} catch (error) {
		lines.push(`could not finish: ${error instanceof Error ? error.message : String(error)}`);
	}
	return lines;
}

interface Settings {
	packages?: (string | { source: string })[];
}

/** The packages on disk that settings.json does not list. pi does not load them, but keeps their files. */
async function undeclaredPackages(settings: Settings, agentDir: string): Promise<{ source: string; path: string }[]> {
	const declared = (settings.packages ?? []).map((entry) => (typeof entry === "string" ? entry : entry.source));
	const npmNames = declared.map((source) => /^npm:(@?[^@]+)/.exec(source)?.[1]);
	// "git@host:owner/repo" and "https://host/owner/repo" both contain the clone's path once ":" reads as "/".
	const gitSources = declared.map((source) => source.replaceAll(":", "/"));

	const manifest = await readFile(join(agentDir, "npm", "package.json"), "utf8").catch(() => "{}");
	const installed = Object.keys((JSON.parse(manifest) as { dependencies?: Record<string, string> }).dependencies ?? {});
	const clones = await findClones(join(agentDir, "git"));
	return [
		...installed
			.filter((name) => !npmNames.includes(name))
			.map((name) => ({ source: `npm:${name}`, path: join(agentDir, "npm", "node_modules", name) })),
		...clones
			.filter((clone) => !gitSources.some((source) => source.includes(clone)))
			.map((clone) => ({ source: `https://${clone}`, path: join(agentDir, "git", clone) })),
	];
}

/** The git clones below `root`, as relative paths such as "github.com/owner/repo". */
async function findClones(root: string, path = ""): Promise<string[]> {
	const entries = await readdir(join(root, path), { withFileTypes: true }).catch(() => []);
	if (path !== "" && entries.some((entry) => entry.name === ".git")) return [path];
	const folders = entries.filter((entry) => entry.isDirectory());
	return (await Promise.all(folders.map((entry) => findClones(root, posix.join(path, entry.name))))).flat();
}

/**
 * The links and JSON configs at the top of `agentDir` that came from the repo and are gone from it: a link shows it by
 * pointing into the checkout, a config by its name in the git history. Everything else there is pi's or the user's.
 */
async function droppedPaths(checkout: string, agentDir: string): Promise<string[]> {
	const history = await run(checkout, "git", "log", "--diff-filter=A", "--no-renames", "--name-only", "--format=", "--", ":(glob)*.json");
	const configs = new Set(history.split("\n").filter((name) => name !== "" && !existsSync(join(checkout, name))));
	const dropped: string[] = [];
	for (const entry of await readdir(agentDir, { withFileTypes: true })) {
		const path = join(agentDir, entry.name);
		if (entry.isSymbolicLink()) {
			const target = resolve(agentDir, await readlink(path));
			if (target.startsWith(checkout + sep) && !existsSync(target)) dropped.push(path);
		} else if (entry.isFile() && configs.has(entry.name)) dropped.push(path);
	}
	return dropped;
}

/** Runs a command in the checkout. git and ssh fail instead of asking for a password on the terminal pi draws on. */
async function run(checkout: string, command: string, ...args: string[]): Promise<string> {
	const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", SSH_ASKPASS: "false", SSH_ASKPASS_REQUIRE: "force" };
	const { stdout } = await execFileAsync(command, args, { cwd: checkout, env, timeout: TIMEOUT_MS });
	return stdout;
}
