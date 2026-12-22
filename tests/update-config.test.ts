import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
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
/** Where the extension looks for what is installed. */
let agentDir: string;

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
		agentDir,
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
		agentDir = join(root, "agent");
		await mkdir(agentDir);
		await git(root, "init", "--bare", "--initial-branch=main", "origin.git");
		await git(root, "clone", "origin.git", author);
		await push({
			"bootstrap.mjs": 'import { copyFileSync } from "node:fs";\ncopyFileSync("settings.json", "installed.json");\n',
			"settings.json": "{}",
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
		expect(await readCheckout("settings.json")).toBe("{}");
	});

	void it("fast-forwards, reconciles, and reloads, keeping local edits to other files", async () => {
		const latest = await push({ "settings.json": '{"packages":[]}' });
		await writeFile(join(checkout, "README.md"), "being tested");
		const pi = load();
		await pi.update();

		expect(pi.log).toEqual(["info: Updating pi-config...", "idle", "models", "reload"]);
		expect(await head()).toBe(latest);
		expect(await readCheckout("installed.json")).toBe('{"packages":[]}');
		expect(await readCheckout("README.md")).toBe("being tested");
	});

	/** Puts packages on disk, and a `pi` that records its calls, deletes only git packages, and always exits with 1. */
	async function installPackages(npm: string[], git: string[]): Promise<() => Promise<string[]>> {
		for (const name of npm) await mkdir(join(agentDir, "npm", "node_modules", name), { recursive: true });
		for (const clone of git) await mkdir(join(agentDir, "git", clone, ".git"), { recursive: true });
		await writeFile(join(agentDir, "npm", "package.json"), JSON.stringify({ dependencies: Object.fromEntries(npm.map((name) => [name, "*"])) }));
		const calls = join(root, "calls");
		await writeFile(calls, "");
		const script = `#!/bin/sh\necho "$PI_CODING_AGENT_DIR $*" >> '${calls}'\ncase "$2" in https://*) rm -r "$PI_CODING_AGENT_DIR/git/\${2#https://}" ;; esac\nexit 1\n`;
		await mkdir(join(root, "bin"));
		await writeFile(join(root, "bin", "pi"), script, { mode: 0o755 });
		vi.stubEnv("PATH", [join(root, "bin"), process.env["PATH"]].join(delimiter));
		return async () => (await readFile(calls, "utf8")).split("\n").filter(Boolean);
	}

	void it("uninstalls only the packages settings.json does not list, and lists them once the reload has cleared the chat", async () => {
		const packages = ["npm:@a/kept", "npm:pinned@1.0.0", { source: "https://host.invalid/o/kept" }, "git@host.invalid:o/ssh"];
		await push({
			"bootstrap.mjs": 'console.log("linked a\\nremoved stale link b\\nbootstrap complete");\n',
			"settings.json": JSON.stringify({ packages }),
		});
		const calls = await installPackages(["@a/kept", "pinned", "@a/dropped"], ["host.invalid/o/kept", "host.invalid/o/ssh", "host.invalid/o/dropped"]);
		const pi = load();
		await pi.update();

		expect(await calls()).toEqual([`${agentDir} remove npm:@a/dropped`, `${agentDir} remove https://host.invalid/o/dropped`]);
		expect(pi.log.slice(-2)).toEqual([
			"reload",
			"info: No longer in pi-config:\nremoved stale link b\ncould not remove package npm:@a/dropped\nremoved package https://host.invalid/o/dropped",
		]);
	});

	void it("removes dropped links and configs, and nothing else, even with nothing to pull", async () => {
		await push({ "dropped.json": "{}", "AGENTS.md": "repo" });
		await git(author, "rm", "dropped.json", "AGENTS.md");
		await git(author, "commit", "-m", "drop");
		await git(author, "push", "origin", "main");
		await git(checkout, "pull", "--no-rebase", "--ff-only", "origin", "main");
		for (const name of ["dropped.json", "settings.json", "auth.json", "AGENTS.md"]) await writeFile(join(agentDir, name), "{}");
		await symlink(join(checkout, "prompts"), join(agentDir, "prompts"));
		await symlink(join(checkout, "README.md"), join(agentDir, "live-link"));
		await symlink(join(root, "nowhere"), join(agentDir, "own-link"));
		const pi = load();
		await pi.update();

		expect(pi.log.at(-1)?.split("\n").sort()).toEqual(
			["info: No longer in pi-config:", `removed ${join(agentDir, "dropped.json")}`, `removed ${join(agentDir, "prompts")}`].sort(),
		);
		expect((await readdir(agentDir)).sort()).toEqual(["AGENTS.md", "auth.json", "live-link", "own-link", "settings.json"]);
	});

	void it("removes nothing without a readable settings.json, and still reloads", async () => {
		await push({ "settings.json": "not JSON" });
		const calls = await installPackages(["kept"], []);
		const pi = load();
		await pi.update();
		expect(await calls()).toEqual([]);
		expect(pi.log.slice(-2)).toEqual(["reload", expect.stringMatching(/could not finish: .*JSON/)]);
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
