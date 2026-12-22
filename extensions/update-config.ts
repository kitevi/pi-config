/**
 * /update-config: brings this checkout of pi-config to the latest commit on `origin/main`, reconciles `~/.pi/agent/`,
 * reloads pi, and lists in the chat what reconciliation removed.
 *
 * When pi starts in the TUI, it also checks whether `origin/main` has a commit the checkout lacks and says so in the
 * chat. The check only reads, so a session can test local edits or an older commit undisturbed. Both notices are UI
 * notifications: the model never sees them, and no session stores them, so a resumed one cannot repeat them.
 */
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname } from "node:path";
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

export function registerUpdateConfig(pi: ExtensionAPI, checkout: string): void {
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
			let output: string;
			try {
				// Only a fast-forward, so git refuses instead of touching local work. Without --no-rebase, a
				// `pull.rebase` setting makes it refuse any local edit, even to files the update leaves alone.
				await run(checkout, "git", "pull", "--no-rebase", "--ff-only", "origin", "main");
				output = await run(checkout, "node", "bootstrap.mjs");
			} catch (error) {
				ui.notify(`Could not update pi-config. ${error instanceof Error ? error.message : String(error)}`, "error");
				return;
			}
			// A reload alone reads models.json too late for the model in use.
			await ctx.modelRegistry.refresh({ allowNetwork: false });
			await ctx.reload();
			// Not sooner: the reload clears the chat.
			const removals = output.split("\n").filter((line) => /^(removed|could not remove) /.test(line));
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

/** Runs a command in the checkout. git and ssh fail instead of asking for a password on the terminal pi draws on. */
async function run(checkout: string, command: string, ...args: string[]): Promise<string> {
	const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", SSH_ASKPASS: "false", SSH_ASKPASS_REQUIRE: "force" };
	const { stdout } = await execFileAsync(command, args, { cwd: checkout, env, timeout: TIMEOUT_MS });
	return stdout;
}
