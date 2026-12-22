import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isBehind, registerUpdateConfig } from "../extensions/update-config.ts";

const execFileAsync = promisify(execFile);

type Handler = (event: unknown, ctx: unknown) => unknown;

let root: string;
/** Where commits are pushed from. */
let author: string;
/** The checkout the extension updates. */
let checkout: string;

const git = async (cwd: string, ...args: string[]): Promise<string> => (await execFileAsync("git", args, { cwd })).stdout.trim();
const head = (): Promise<string> => git(checkout, "rev-parse", "HEAD");
const readCheckout = (name: string): Promise<string> => readFile(join(checkout, name), "utf8");

/** Pushes a commit that sets `files` to `origin/main` and returns its id. */
async function push(files: Record<string, string>): Promise<string> {
	for (const [name, text] of Object.entries(files)) await writeFile(join(author, name), text);
	await git(author, "add", ".");
	await git(author, "commit", "-m", "change");
	await git(author, "push", "origin", "main");
	return git(author, "rev-parse", "HEAD");
}

/** Loads the extension for the checkout and records, in order, what the user sees and what pi is told to do. */
function load() {
	const log: string[] = [];
	const handlers = new Map<string, Handler>();
	let command: Handler | undefined;
	registerUpdateConfig(
		{
			on: (event: string, handler: Handler) => void handlers.set(event, handler),
			registerCommand: (_name: string, options: { handler: Handler }) => {
				command = options.handler;
			},
		} as never,
		checkout,
	);
	const ui = { notify: (message: string, type: string) => void log.push(`${type}: ${message}`) };
	let reloaded = false;
	const start = (reason: string, mode: string) => handlers.get("session_start")?.({ type: "session_start", reason }, { mode, ui });
	const update = () =>
		command?.("", {
			// As in pi, where a context throws once a reload has replaced it.
			get ui() {
				if (reloaded) throw new Error("This extension ctx is stale");
				return ui;
			},
			waitForIdle: async () => void log.push("idle"),
			modelRegistry: { refresh: async () => void log.push("models") },
			reload: async () => {
				reloaded = true;
				log.push("reload");
			},
		});
	return { log, start, update };
}

void describe("update-config", () => {
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "update-config-"));
		const config = join(root, "gitconfig");
		await writeFile(config, "[user]\n\tname = t\n\temail = t@example.invalid\n[pull]\n\trebase = true\n");
		vi.stubEnv("GIT_CONFIG_GLOBAL", config);
		vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
		author = join(root, "author");
		checkout = join(root, "checkout");
		await git(root, "init", "--bare", "--initial-branch=main", "origin.git");
		await git(root, "clone", "origin.git", author);
		await push({
			"bootstrap.mjs": 'import { copyFileSync } from "node:fs";\ncopyFileSync("settings.json", "installed.json");\n',
			"settings.json": "old",
			"README.md": "old",
		});
		await git(root, "clone", "origin.git", checkout);
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await rm(root, { recursive: true, force: true });
	});

	void it("is behind only when origin/main has a commit the checkout lacks, and finds out without fetching", async () => {
		expect(await isBehind(checkout)).toBe(false);

		await git(checkout, "commit", "--allow-empty", "-m", "not pushed yet");
		expect(await isBehind(checkout)).toBe(false);

		const seen = await git(checkout, "rev-parse", "origin/main");
		await push({ "settings.json": "new" });
		expect(await isBehind(checkout)).toBe(true);
		expect(await git(checkout, "rev-parse", "origin/main")).toBe(seen);

		await git(checkout, "fetch");
		expect(await isBehind(checkout)).toBe(true);
	});

	void it("tells the user once, when pi starts in the TUI", async () => {
		await push({ "settings.json": "new" });
		const pi = load();
		for (const reason of ["reload", "new", "resume", "fork"]) pi.start(reason, "tui");
		for (const mode of ["print", "json", "rpc"]) pi.start("startup", mode);
		pi.start("startup", "tui");

		await vi.waitFor(() => expect(pi.log).not.toEqual([]), { timeout: 10_000 });
		expect(pi.log).toEqual(["warning: pi-config is out of date. Run /update-config to get the latest commit and reload pi."]);
		expect(await readCheckout("settings.json")).toBe("old");
	});

	void it("fast-forwards, reconciles, and reloads, keeping local edits to other files", async () => {
		const latest = await push({ "settings.json": "new" });
		await writeFile(join(checkout, "README.md"), "being tested");
		const pi = load();
		await pi.update();

		expect(pi.log).toEqual(["info: Updating pi-config...", "idle", "models", "reload"]);
		expect(await head()).toBe(latest);
		expect(await readCheckout("installed.json")).toBe("new");
		expect(await readCheckout("README.md")).toBe("being tested");
	});

	void it("lists what reconciliation removed once the reload has cleared the chat", async () => {
		const lines = ["linked a", "removed b", "could not remove package c: d", "bootstrap complete"];
		await push({ "bootstrap.mjs": `console.log(${JSON.stringify(lines.join("\n"))});\n` });
		const pi = load();
		await pi.update();
		expect(pi.log.slice(-2)).toEqual(["reload", "info: No longer in pi-config:\nremoved b\ncould not remove package c: d"]);
	});

	void it("changes nothing and gives git's reason when local work is in the way", async () => {
		await push({ "settings.json": "new" });
		const before = await head();
		await writeFile(join(checkout, "settings.json"), "being tested");
		const edited = load();
		await edited.update();
		expect(edited.log.at(-1)).toMatch(/^error: Could not update pi-config\. .*settings\.json/s);
		expect(await head()).toBe(before);
		expect(await readCheckout("settings.json")).toBe("being tested");

		await git(checkout, "commit", "-am", "local");
		const diverged = load();
		await diverged.update();
		expect(diverged.log.at(-1)).toMatch(/^error: Could not update pi-config\. .*Not possible to fast-forward/s);
		expect(await readCheckout("settings.json")).toBe("being tested");

		expect([...edited.log, ...diverged.log]).not.toContain("reload");
		await expect(readCheckout("installed.json")).rejects.toThrow("ENOENT");
	});

	void it("does not reload pi when reconciliation fails", async () => {
		await push({ "bootstrap.mjs": 'throw new Error("bad settings");\n' });
		const pi = load();
		await pi.update();
		expect(pi.log.at(-1)).toMatch(/^error: Could not update pi-config\. .*bad settings/s);
		expect(pi.log).not.toContain("reload");
	});
});
