import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { register } from "../extensions/browser.ts";

const execFileAsync = promisify(execFile);
const extension = join(dirname(dirname(fileURLToPath(import.meta.url))), "extensions", "browser.ts");

interface BrowserTool {
	execute(id: string, params: object, signal: AbortSignal | undefined, onUpdate: undefined, ctx: { cwd: string }): Promise<{ content: Array<{ text: string }> }>;
}

let root: string;

/** Starts a pi session and returns its `browser` tool as a function. */
function session(agentDir: string, store: string) {
	const registered: { tool?: BrowserTool } = {};
	register({ registerTool: (tool: BrowserTool) => (registered.tool = tool) } as never, agentDir, store);
	return async (script: string, options: { timeout?: number } = {}, signal?: AbortSignal): Promise<string | undefined> =>
		(await registered.tool?.execute("call", { script, ...options }, signal, undefined, { cwd: root }))?.content[0]?.text;
}

/** The processes whose command line has `text` in it. */
async function processes(text: string): Promise<number[]> {
	const { stdout } = await execFileAsync("ps", ["-axo", "pid=,args="]);
	return stdout
		.split("\n")
		.filter((line) => line.includes(text))
		.map((line) => Number.parseInt(line, 10));
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pi-browser-"));
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

/** Stands in for Playwright and its installer; its Chromium starts only when it belongs to the Playwright on disk. */
const FAKE_PLAYWRIGHT = {
	"cli.js": `const { appendFileSync, existsSync, writeFileSync } = require("node:fs");
appendFileSync(process.env.FAKE + "/log", process.argv.slice(2).join(" ") + "\\n");
if (existsSync(process.env.FAKE + "/offline")) throw new Error("no network");
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_200); // a slow download
writeFileSync(process.env.PLAYWRIGHT_BROWSERS_PATH + "/chromium", require("./package.json").version);`,
	"index.js": `const { readFileSync } = require("node:fs");
const { version } = require("./package.json");
const page = { url: () => "http://localhost/", locator: () => ({ ariaSnapshot: async () => '- button "Go"' }) };
const context = { setDefaultTimeout() {}, setDefaultNavigationTimeout() {}, newPage: async () => page };
exports.chromium = {
	launch: async () => {
		if (readFileSync(process.env.PLAYWRIGHT_BROWSERS_PATH + "/chromium", "utf8") !== version) throw new Error("Executable doesn't exist");
		return { newContext: async () => context, version: () => version };
	},
};`,
};

void describe.skipIf(process.platform === "win32")("browser", () => {
	let browse: ReturnType<typeof session>;
	const playwright = (file: string): string => join(root, "agent", "npm", "node_modules", "playwright-core", file);
	const installPlaywright = (version: string): Promise<void> => writeFile(playwright("package.json"), JSON.stringify({ version }));

	beforeEach(async () => {
		await mkdir(playwright("."), { recursive: true });
		for (const [name, source] of Object.entries(FAKE_PLAYWRIGHT)) await writeFile(playwright(name), source);
		await installPlaywright("1.0.0");
		await mkdir(join(root, "store"));
		await writeFile(join(root, "store", "chromium"), "1.0.0");
		vi.stubEnv("FAKE", root);
		browse = session(join(root, "agent"), join(root, "store"));
	});

	void it("downloads the matching Chromium after a Playwright update, and does not count that as the script's time", async () => {
		await installPlaywright("2.0.0");
		const script = "await new Promise((r) => setTimeout(r, 50)); return browser.version();";
		expect(await browse(script, { timeout: 1 })).toBe("2.0.0");
		expect(await browse(script, { timeout: 1 })).toBe("2.0.0");
		expect(await readFile(join(root, "log"), "utf8")).toBe("install --only-shell chromium\n");
	});

	void it("says when Chromium cannot be downloaded, and tries again at the next call", async () => {
		await installPlaywright("2.0.0");
		await writeFile(join(root, "offline"), "");
		await expect(browse("return 1")).rejects.toThrow("no network");
		await rm(join(root, "offline"));
		expect(await browse("return browser.version()")).toBe("2.0.0");
	});

	void it("answers with what the script prints and returns", async () => {
		expect(await browse('const page = "own"; console.log(page, typeof require("fs").readFileSync); return { ok: true };')).toBe('own function\n{\n "ok": true\n}');
		expect(await browse("const nothing = 1;")).toBe("The script printed nothing.");
	});

	void it("names the line that failed and shows the page", async () => {
		const failure = /^before\nError: no such button\n {4}at script\.js:2:7\nThe page is http:\/\/localhost\/:\n- button "Go"$/;
		await expect(browse('console.log("before");\nthrow new Error("no such button");')).rejects.toThrow(failure);
		await expect(browse("const a = ;")).rejects.toThrow(/^script\.js:1\nconst a = ;\n {10}\^\n\nSyntaxError: Unexpected token ';'$/);
	});

	void it("stops a script when its time is up, also one stuck in an endless loop", { timeout: 20_000 }, async () => {
		await expect(browse("await new Promise(() => {});", { timeout: 1 })).rejects.toThrow("The script was stopped after 1 seconds.");
		await expect(browse("while (true) {}", { timeout: 1 })).rejects.toThrow("The script no longer answered, so it was stopped.");
	});

	void it("lets two scripts have a browser at once, and the others wait", async () => {
		const script = "const from = Date.now(); await new Promise((r) => setTimeout(r, 300)); return [from, Date.now()];";
		const spans = (await Promise.all(Array.from({ length: 5 }, () => browse(script)))).map((text) => JSON.parse(text ?? "") as [number, number]);
		const atOnce = spans.map(([from]) => spans.filter(([start, end]) => start <= from && from < end).length);
		expect(Math.max(...atOnce)).toBeLessThanOrEqual(2);
	});
});

const realPlaywright = join(getAgentDir(), "npm", "node_modules", "playwright-core");
const realStore = join(homedir(), ".cache", "pi-playwright");

/** Needs the Chromium that pi's first browser call downloads. */
void describe.skipIf(process.platform === "win32" || !existsSync(realPlaywright) || !existsSync(realStore))("browser cleanup", () => {
	const WAITING = 'await page.goto("data:text/html,<h1>Gate 4</h1>"); await page.waitForTimeout(60_000);';
	const STUCK = 'await page.goto("data:text/html,<h1>Gate 4</h1>"); while (true) {}';
	/** Chromium's main process, found by its profile folder; the others end with it. */
	const chromium = (): Promise<number[]> => processes(`--user-data-dir=${root}`);
	const opened = (): Promise<void> => vi.waitFor(async () => expect(await chromium()).toHaveLength(1), { timeout: 15_000 });
	const gone = (): Promise<void> => vi.waitFor(async () => expect(await chromium()).toEqual([]), { timeout: 5_000 });

	/** Another pi, which can be killed. */
	const otherPi = (script: string) => {
		const code = `const { register } = await import(${JSON.stringify(extension)}); let tool;
register({ registerTool: (t) => (tool = t) }, ${JSON.stringify(getAgentDir())}, ${JSON.stringify(realStore)});
await tool.execute("call", { script: ${JSON.stringify(script)} }, undefined, undefined, { cwd: ${JSON.stringify(root)} });`;
		return spawn("node", ["--input-type=module", "-e", code], { stdio: "ignore" });
	};

	beforeEach(() => {
		// Playwright puts the profile there, which tells this test's Chromium from any other.
		vi.stubEnv("TMPDIR", root);
	});

	void it("shows a real page, and leaves neither Chromium nor its profile behind", { timeout: 30_000 }, async () => {
		const browse = session(getAgentDir(), realStore);
		expect(await browse('await page.goto("data:text/html,<h1>Gate 4</h1>"); return page.textContent("h1");')).toBe("Gate 4");
		await gone();
		expect(await readdir(root)).toEqual([]);
	});

	void it("closes Chromium on Esc, also when the script is stuck in an endless loop", { timeout: 60_000 }, async () => {
		const browse = session(getAgentDir(), realStore);
		for (const script of [WAITING, STUCK]) {
			const esc = new AbortController();
			const answer = browse(script, {}, esc.signal).catch((error: Error) => error.message);
			await opened();
			esc.abort();
			expect(await answer).toBe("The operation was aborted");
			await gone();
		}
	});

	void it("closes Chromium when the script's process is killed", { timeout: 30_000 }, async () => {
		const pi = otherPi(WAITING);
		await opened();
		const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid="]);
		const runner = stdout.split("\n").map((line) => line.trim().split(/\s+/).map(Number)).find(([, parent]) => parent === pi.pid)?.[0];
		process.kill(runner ?? Number.NaN, "SIGKILL");
		await gone();
	});

	void it("closes Chromium when pi is killed, also when the script is stuck in an endless loop", { timeout: 60_000 }, async () => {
		for (const script of [WAITING, STUCK]) {
			const pi = otherPi(script);
			await opened();
			pi.kill("SIGKILL");
			await gone();
		}
	});
});
