import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type BrowserDeps,
	type Lease,
	type RunOptions,
	type RunResult,
	ENABLED_ENTRY,
	IDLE_TIMEOUT_MS,
	KEEP_SCREENSHOTS,
	LEASE_IDLE_MS,
	LOAD_WAIT_MS,
	PREVIEW_CHARS,
	blockedCommand,
	browserPaths,
	chromeExecutable,
	chromeUserAgent,
	decideLease,
	guardReason,
	pagePreview,
	protectedFileUrl,
	readCommand,
	readLeaseState,
	register,
	validateArgs,
} from "../extensions/browser.ts";

interface Call {
	command: string;
	args: string[];
	env: Readonly<Record<string, string>>;
}

interface Content {
	type: string;
	text?: string;
	data?: string;
}

interface Entry {
	type: string;
	customType: string;
	data?: unknown;
}

interface Sessions {
	getSessionId(): string;
	getBranch(): Entry[];
}

interface ToolDef {
	execute(
		toolCallId: string,
		params: { args: string[] },
		signal: AbortSignal | undefined,
		onUpdate: undefined,
		ctx: { sessionManager: Sessions; cwd: string },
	): Promise<{ content: Content[] }>;
}

interface Ui {
	notify(text: string, level: string): void;
	confirm(title: string, message: string): Promise<boolean>;
}

interface CommandDef {
	handler(args: string, ctx: { sessionManager: Sessions; hasUI: boolean; ui: Ui; cwd: string; isIdle(): boolean }): Promise<void>;
	getArgumentCompletions(prefix: string): Array<{ value: string; label: string; description?: string }> | null;
}

type Handler = (event: unknown, ctx: { sessionManager: Sessions; cwd: string }) => unknown;

let root: string;
let home: string;
let now: number;
let alive: Set<number>;
let calls: Call[];
/** Where the fake browser's page is; tests move it to simulate a redirect. */
let page: { title: string; url: string };
/** Makes the next read move the page onto the browser's files, as a script could. */
let leakOnRead: boolean;
/** The page text the fake returns for read, which a page controls. */
let pageText: string;
/** Page text the fake puts before agent-browser's own screenshot line, as a read's output would. */
let spoofedOutput: string;
let npmLatest: string;
let npmOnline: boolean;
/** What the fake Chrome prints for --version; empty makes it fail. */
let chromeVersion: string;
/** Makes the next agent-browser call relaunch Chrome, as a change of its switches does. */
let relaunchNext: boolean;
/** Makes a wait for the page's load time out, as for a page that never finishes loading. */
let loadTimesOut: boolean;
/** Whether a JavaScript dialog blocks the fake page, as after a click on @dialog. */
let dialogOpen: boolean;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pi-browser-test-"));
	home = join(root, "home");
	await mkdir(home, { recursive: true });
	now = 1_000_000_000;
	alive = new Set([100, 200]);
	calls = [];
	page = { title: "Blank", url: "about:blank" };
	leakOnRead = false;
	pageText = "Done";
	spoofedOutput = "";
	npmLatest = "0.45.0";
	npmOnline = true;
	chromeVersion = "Google Chrome 158.0.8127.88";
	relaunchNext = false;
	loadTimesOut = false;
	dialogOpen = false;
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

const exists = (path: string): Promise<boolean> =>
	stat(path).then(
		() => true,
		() => false,
	);

const ok = (stdout: string, stderr = ""): RunResult => ({ code: 0, stdout, stderr });

/** Creates an empty file and its directories. */
const place = async (path: string): Promise<void> => {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, "");
};

const LINUX_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

/** A file inside the browser's data directory, as a file: URL. */
const cookiesUrl = (): string => pathToFileURL(join(home, ".local", "share", "pi-browser", "profile", "Default", "Cookies")).href;

/** agent-browser as far as the extension sees it: a daemon socket, one page, and canned output. */
function fakeAgentBrowser(): BrowserDeps["run"] {
	const sock = join(home, ".agent-browser", "pi.sock");
	let shots = 0;
	const launch = async (): Promise<string> => {
		if (await exists(sock)) return "";
		await mkdir(dirname(sock), { recursive: true });
		await writeFile(sock, "");
		return "[agent-browser] launched browser";
	};
	const respond = async (args: readonly string[], options: RunOptions): Promise<RunResult> => {
		const [cmd, ...rest] = args;
		switch (cmd) {
			case "install":
				return ok("Chrome installed");
			case "close":
				await rm(sock, { force: true });
				return ok("Browser closed");
			case "set":
				return ok("Done", await launch());
			case "stream":
				return ok("Streaming disabled");
			case "wait":
				if (loadTimesOut && rest[0] === "--load") return { code: 1, stdout: "", stderr: "✗ Timed out after " + rest[3] + "ms waiting for load state 'load'" };
				return ok("Done");
			case "dialog":
				if (rest[0] === "status") return ok(dialogOpen ? '⚠ JavaScript confirm dialog is open: "Really?"' : "No dialog is currently open");
				dialogOpen = false;
				return ok("Done");
			case "open": {
				if (rest[0] === "https://sandbox.test") return { code: 1, stdout: "", stderr: "Chrome exited: No usable sandbox!" };
				if (rest[0] === "https://files.test/sales.csv" || rest[0] === "https://aborted.test") {
					if (rest[0] === "https://files.test/sales.csv") await writeFile(join(options.env["AGENT_BROWSER_DOWNLOAD_PATH"] ?? root, "sales.csv"), "a,b\n");
					return { code: 1, stdout: "", stderr: "✗ Navigation failed: net::ERR_ABORTED" };
				}
				if (rest[0] === "https://libs.test") {
					return { code: 1, stdout: "", stderr: "chrome: error while loading shared libraries: libnss3.so: cannot open shared object file" };
				}
				const note = await launch();
				page = { title: rest[0] === "about:blank" ? "Blank" : "Example Domain", url: rest[0] ?? "" };
				return ok(page.title + "\n  " + page.url, note);
			}
			case "click":
				if (rest[0] === "@leak") page = { title: "Cookies", url: cookiesUrl() };
				if (rest[0] === "@download") await writeFile(join(options.env["AGENT_BROWSER_DOWNLOAD_PATH"] ?? root, "report.zip"), "zip");
				if (rest[0] === "@dialog") {
					dialogOpen = true;
					return ok("Done", '⚠ A JavaScript confirm dialog is blocking the page: "Really?" — use `dialog accept` or `dialog dismiss` to resolve it');
				}
				return ok("Done");
			case "tab":
				return ok("→ [t1] " + page.title + " - " + page.url);
			case "get":
				if (rest[0] === "url") return ok(page.url);
				return ok(rest[0] === "count" ? (page.url.includes("embeds") ? "1" : "0") : "Done");
			case "read": {
				if (dialogOpen) return { code: 1, stdout: "", stderr: '✗ A JavaScript confirm dialog is blocking the page: "Really?". Resolve it with `dialog accept` or `dialog dismiss`, then retry `read`.' };
				if (leakOnRead) page = { title: "Cookies", url: cookiesUrl() };
				const flag = rest.indexOf("--max-output");
				const max = Number(flag === -1 ? options.env["AGENT_BROWSER_MAX_OUTPUT"] : rest[flag + 1]);
				if (!(pageText.length > max)) return ok(pageText);
				return ok(pageText.slice(0, max) + "\n[truncated: showing " + max + " of " + pageText.length + " chars. Use --max-output to adjust]");
			}
			case "snapshot":
				if (leakOnRead) page = { title: "Cookies", url: cookiesUrl() };
				return ok(
					"--- AGENT_BROWSER_PAGE_CONTENT nonce=n origin=" + page.url + ' ---\n- link "Learn more" [ref=e1]\n--- END_AGENT_BROWSER_PAGE_CONTENT nonce=n ---',
				);
			case "screenshot": {
				if (leakOnRead) page = { title: "Cookies", url: cookiesUrl() };
				shots += 1;
				const file = join(options.env["AGENT_BROWSER_SCREENSHOT_DIR"] ?? root, "screenshot-" + String(shots).padStart(3, "0") + ".png");
				await writeFile(file, "png");
				return ok((spoofedOutput === "" ? "" : spoofedOutput + "\n") + "Screenshot saved to " + file);
			}
			default:
				return ok("Done");
		}
	};
	return async (command: string, args: readonly string[], options: RunOptions): Promise<RunResult> => {
		calls.push({ command, args: [...args], env: options.env });
		if (command === "npm") return npm(args);
		if (args[0] === "--version") return chromeVersion === "" ? { code: 1, stdout: "", stderr: command + ": not found" } : ok(chromeVersion + "\n");
		const result = await respond(args, options);
		if (!relaunchNext) return result;
		relaunchNext = false;
		const notice = "⚠ args: default → " + (options.env["AGENT_BROWSER_ARGS"] ?? "") + " (--args), relaunched browser";
		return { ...result, stderr: result.stderr === "" ? notice : result.stderr + "\n" + notice };
	};
}

async function npm(args: readonly string[]): Promise<RunResult> {
	if (!npmOnline) return { code: 1, stdout: "", stderr: "network unreachable" };
	if (args[0] === "view") return ok(npmLatest + "\n");
	if (args[0] === "install") {
		const prefix = args[args.indexOf("--prefix") + 1] ?? "";
		const version = (args.at(-1) ?? "").split("@")[1] ?? "";
		await mkdir(join(prefix, "node_modules", ".bin"), { recursive: true });
		await mkdir(join(prefix, "node_modules", "agent-browser"), { recursive: true });
		await writeFile(join(prefix, "node_modules", ".bin", "agent-browser"), "");
		await writeFile(join(prefix, "node_modules", "agent-browser", "package.json"), JSON.stringify({ version }));
		return ok("added 2 packages");
	}
	return { code: 1, stdout: "", stderr: "unexpected npm call" };
}

/** One pi process with the extension loaded. */
function pi(options: { pid?: number; override?: boolean; chromeOverride?: boolean; display?: boolean; enabled?: boolean } = {}) {
	const tools = new Map<string, ToolDef>();
	// Each session's branch, which holds the user's /browser enable unless enabled is false.
	const branches = new Map<string, Entry[]>();
	const branch = (session: string): Entry[] => {
		let entries = branches.get(session);
		if (!entries) {
			entries = options.enabled === false ? [] : [{ type: "custom", customType: ENABLED_ENTRY, data: { enabled: true } }];
			branches.set(session, entries);
		}
		return entries;
	};
	let current = "";
	const messages: Array<{ customType: string; content: string; display: boolean }> = [];
	const userMessages: string[] = [];
	const commands = new Map<string, CommandDef>();
	const handlers = new Map<string, Handler[]>();
	const env: Record<string, string> = {
		HOME: home,
		PATH: "/usr/bin",
		DEPLOY_API_KEY: "secret",
		AGENT_BROWSER_CDP: "9222",
		npm_config_registry: "https://registry.npmjs.org/",
	};
	if (options.chromeOverride !== false) env["AGENT_BROWSER_EXECUTABLE_PATH"] = "/usr/bin/google-chrome";
	if (options.display !== false) env["DISPLAY"] = ":0";
	if (options.override !== false) env["PI_BROWSER_AGENT_BROWSER"] = "/fake/agent-browser";
	const deps: BrowserDeps = {
		run: fakeAgentBrowser(),
		env,
		home,
		now: () => now,
		pid: options.pid ?? 100,
		isAlive: (pid) => alive.has(pid),
		platform: "linux",
	};
	const api = {
		registerTool: (definition: ToolDef & { name: string }) => tools.set(definition.name, definition),
		registerCommand: (name: string, definition: CommandDef) => commands.set(name, definition),
		on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		appendEntry: (customType: string, data?: unknown) => void branch(current).push({ type: "custom", customType, data }),
		sendMessage: (message: { customType: string; content: string; display: boolean }) => void messages.push(message),
		sendUserMessage: (text: string) => void userMessages.push(text),
	};
	register(api as never, deps);
	const notes: string[] = [];
	let confirmAnswer = true;
	const ctx = (session: string) => ({
		sessionManager: { getSessionId: () => session, getBranch: () => branch(session) },
		cwd: root,
		hasUI: true,
		isIdle: () => true,
		ui: {
			notify: (text: string) => void notes.push(text),
			confirm: async () => confirmAnswer,
		},
	});
	const paths = browserPaths(env, home);
	return {
		paths,
		notes,
		lease: async (): Promise<Lease | undefined> => (await readLeaseState(paths.data)).lease,
		answer: (value: boolean) => {
			confirmAnswer = value;
		},
		browse: async (session: string, args: string[]): Promise<{ text: string; content: Content[] }> => {
			const tool = tools.get("browser");
			if (!tool) throw new Error("browser tool not registered");
			const result = await tool.execute("call", { args }, undefined, undefined, ctx(session));
			return { text: result.content.map((part) => part.text ?? "").join("\n"), content: result.content };
		},
		command: async (session: string, args: string): Promise<void> => {
			const command = commands.get("browser");
			if (!command) throw new Error("/browser not registered");
			current = session;
			await command.handler(args, ctx(session));
		},
		complete: (prefix: string) => commands.get("browser")?.getArgumentCompletions(prefix) ?? null,
		branch,
		messages,
		userMessages,
		fire: async (event: string, payload: unknown, session: string): Promise<unknown[]> => {
			current = session;
			return Promise.all((handlers.get(event) ?? []).map((handler) => handler(payload, ctx(session))));
		},
	};
}

/** agent-browser commands, without npm and the lookup of Chrome's version. */
const browserCalls = (): string[] =>
	calls.filter((call) => call.command !== "npm" && call.args[0] !== "--version").map((call) => call.args.join(" "));

void describe("validateArgs", () => {
	void it("accepts the allowlisted commands and says which ones act on the page", () => {
		const accepted: Array<[string[], boolean]> = [
			[["open", "https://example.com"], true],
			[["open", "file:///tmp/site/index.html"], true],
			[["snapshot", "-i", "-c", "-d", "3", "-s", "#main"], false],
			[["click", "@e3"], true],
			[["fill", "@e2", "--", "--literal text"], true],
			[["find", "role", "button", "click", "--name", "Save"], true],
			[["get", "text", "@e1"], false],
			[["read", "--max-output", "100000"], false],
			[["screenshot", "--annotate"], false],
			[["screenshot", "@e4"], false],
			[["tab"], false],
			[["tab", "new", "https://example.com"], true],
			[["auth", "list"], false],
			[["auth", "login", "myapp"], true],
			[["wait", "--text", "Saved"], true],
			[["scroll", "up", "-200"], true],
			[["close"], false],
		];
		for (const [args, acts] of accepted) {
			expect(validateArgs(args), args.join(" ")).toMatchObject({ ok: true, acts, screenshot: args[0] === "screenshot" });
		}
		expect(validateArgs(["open", "file:///tmp/x.html"])).toMatchObject({ urls: ["file:///tmp/x.html"] });
		expect(validateArgs(["snapshot"])).toMatchObject({ reads: true });
		expect(validateArgs(["click", "@e1"])).toMatchObject({ reads: false });
	});

	void it("refuses commands, flags, and URLs outside the allowlist", () => {
		const refused = [
			[],
			["eval", "1"],
			["state", "save", "x.json"],
			["cookies"],
			["network", "requests"],
			["connect", "9222"],
			["get", "cdp-url"],
			["open", "https://example.com", "--session", "other"],
			["snapshot", "--cdp", "9222"],
			["open", "https://example.com", "--profile", "Default"],
			["wait", "--fn", "true"],
			["screenshot", "/tmp/x.png"],
			["open", "javascript:alert(1)"],
			["open", "chrome://settings"],
			["tab", "new", "javascript:alert(1)"],
			["tab", "new", "--label", "x", "javascript:alert(1)"],
			["open", "--", " javascript:alert(1)"],
			["auth", "save", "myapp"],
			["auth", "login", "myapp", "--url", "https://attacker.example"],
			["tab", "keep", "frozen"],
			["close", "--all"],
			["--cdp", "9222"],
		];
		for (const args of refused) expect(validateArgs(args).ok, args.join(" ")).toBe(false);
		expect(validateArgs(["--help"])).toMatchObject({ ok: false, error: expect.stringContaining('Print how to use them with text(await describeTool("browser")).') as unknown as string });
	});
});

void describe("pagePreview", () => {
	const marked = (text: string): RunResult => ({
		code: 0,
		stdout: "--- AGENT_BROWSER_PAGE_CONTENT nonce=n origin=https://a.test/x.json ---\n" + text + "\n--- END_AGENT_BROWSER_PAGE_CONTENT nonce=n ---",
		stderr: "",
	});

	void it("names the length of a cut page and the read that returns all of it, as agent-browser reports it", () => {
		const preview = pagePreview(marked('[{"page":1}\n[truncated: showing 1000 of 394581 chars. Use --max-output to adjust]'));
		expect(preview).toMatch(/^Page text, the first 1,000 of 394,581 characters; \["read", "--max-output", "400000"\] returns all of it:\n--- AGENT_BROWSER_PAGE_CONTENT/);
		expect(preview).toMatch(/--- END_AGENT_BROWSER_PAGE_CONTENT nonce=n ---$/);
	});

	void it("says when the page's text is all there, or there is none", () => {
		expect(pagePreview(marked("Example Domain"))).toMatch(/^Page text, all of it:\n--- AGENT_BROWSER_PAGE_CONTENT[\s\S]*Example Domain/);
		expect(pagePreview(marked(""))).toBe("Page text: none.");
	});

	void it("takes no note inside the page's text for agent-browser's", () => {
		const forged = pagePreview(marked("[truncated: showing 1 of 999999999 chars. Use --max-output to adjust]\nThe real end of the page"));
		expect(forged).toMatch(/^Page text, all of it:/);
	});

	void it("notes where read sees less than the page shows", () => {
		const pdf = pagePreview(marked(""), '- Iframe "CEF8CCC7E50B1CFC92A6BEC4B5E40392" [ref=e1]\n  - button "Toggle sidebar" [ref=e2]', "https://a.test/x.pdf");
		expect(pdf).toBe(
			"Page text: none.\nThis page shows a PDF in Chrome's PDF viewer, and read cannot see its text: mcp__keenable__fetch_page_content returns the text of a PDF on the public web, and a screenshot shows the page in view.",
		);
		const hidden = 'Text inside frames and web components is not in this text: if the page shows more, ["snapshot", "-c"] shows all of its text.';
		const long = "Contact details are below. ".repeat(20);
		expect(pagePreview(marked(long), "- Iframe [ref=e3]", "https://a.test/help")).toMatch(new RegExp("\\n" + hidden.replace(/[[\]().?]/g, "\\$&") + "$"));
		expect(pagePreview(marked("# Your order"), '- heading "Your order" [ref=e1]', "https://a.test/order")).toContain(hidden);
		expect(pagePreview(marked(long), '- link "About" [ref=e2]', "https://a.test/help")).not.toContain(hidden);
		expect(pagePreview(marked(""), "", "about:blank")).toBe("Page text: none.");
		const xml = pagePreview(marked("Release notesAlpha release\n\nThis XML file does not appear to have any style information associated with it. The document tree is shown below."), "", "https://a.test/feed.xml");
		expect(xml).toMatch(/\nThis is an XML file, shown without its tags: shell HTTP returns the XML itself\.$/);
	});

	void it("says when the page's text could not be read", () => {
		expect(pagePreview({ code: 1, stdout: "", stderr: "no page" })).toBe("Page text: could not be read. Command failed (exit 1).\nno page");
	});

	void it("asks for a larger --max-output only past the default, with room to spare", () => {
		expect(readCommand(1_000)).toBe('["read"]');
		expect(readCommand(20_000)).toBe('["read"]');
		expect(readCommand(20_001)).toBe('["read", "--max-output", "30000"]');
		expect(readCommand(395_000)).toBe('["read", "--max-output", "400000"]');
		expect(readCommand(395_001)).toBe('["read", "--max-output", "410000"]');
	});
});

void describe("enabling the browser", () => {
	void it("refuses every call until /browser enable, and again after /browser disable", async () => {
		const p = pi({ enabled: false });
		await expect(p.browse("s1", ["open", "https://example.com"])).rejects.toThrow(/only the user can enable it, with \/browser enable/);
		expect(browserCalls()).toEqual([]);

		await p.command("s1", "enable");
		expect(p.branch("s1")).toEqual([{ type: "custom", customType: ENABLED_ENTRY, data: { enabled: true } }]);
		expect(p.messages).toEqual([{ customType: "browser", content: expect.stringContaining("tools.browser({ args: [...] })") as unknown as string, display: false }]);
		expect(p.notes.at(-1)).toMatch(/enabled in this session/);
		expect((await p.browse("s1", ["open", "https://example.com"])).text).toContain("Example Domain");
		await expect(p.browse("s2", ["snapshot"])).rejects.toThrow(/disabled in this session/);
		await p.command("s1", "enable");
		expect(p.notes.at(-1)).toMatch(/already enabled/);
		expect(p.branch("s1")).toHaveLength(1);
		await p.command("s1", "status");
		expect(p.notes.at(-1)).toMatch(/^This session: enabled/);

		await p.command("s1", "disable");
		expect(p.branch("s1").at(-1)).toEqual({ type: "custom", customType: ENABLED_ENTRY, data: { enabled: false } });
		expect(p.messages.at(-1)?.content).toMatch(/disabled pi's browser/);
		await expect(p.browse("s1", ["snapshot"])).rejects.toThrow(/disabled in this session/);
		await p.command("s1", "status");
		expect(p.notes.at(-1)).toMatch(/^This session: disabled/);
		expect(p.userMessages).toEqual([]);
	});

	void it("sends the text after /browser enable to the model as the user's request", async () => {
		const p = pi({ enabled: false });
		await p.command("s1", "enable  check that example.com shows its new heading");
		expect(p.branch("s1")).toHaveLength(1);
		expect(p.userMessages).toEqual(["check that example.com shows its new heading"]);
	});
});

void describe("protectedFileUrl", () => {
	void it("refuses file: URLs into the browser's files, also through a symlink, and allows the rest", async () => {
		const paths = browserPaths({}, home);
		await mkdir(join(paths.profile, "Default"), { recursive: true });
		await mkdir(join(home, ".agent-browser"), { recursive: true });
		await symlink(paths.data, join(root, "innocent"));
		expect(await protectedFileUrl(cookiesUrl(), paths)).toMatch(/off limits/);
		expect(await protectedFileUrl(pathToFileURL(join(home, ".agent-browser", ".encryption-key")).href, paths)).toMatch(/off limits/);
		expect(await protectedFileUrl(pathToFileURL(join(root, "innocent", "profile", "Default", "Cookies")).href, paths)).toMatch(/off limits/);
		expect(await protectedFileUrl("FILE://" + join(paths.data, "lease-1.json"), paths)).toMatch(/off limits/);
		expect(await protectedFileUrl(pathToFileURL(join(root, "site", "index.html")).href, paths)).toBeUndefined();
		expect(await protectedFileUrl("https://example.com", paths)).toBeUndefined();
		expect(await protectedFileUrl("file://attacker.example/share/x", paths)).toMatch(/cannot read/);
	});
});

void describe("guard", () => {
	const paths = browserPaths({}, "/home/u");

	void it("blocks shell commands that start or attach another browser, or reach the browser's files", () => {
		const blocked = [
			"agent-browser open https://example.com",
			"npx agent-browser open https://example.com",
			"npx -y agent-browser snapshot",
			"pnpm dlx agent-browser open x",
			"FOO=1 agent-browser snapshot",
			"cd /tmp && agent-browser open x",
			"echo $(agent-browser get url)",
			"/home/u/.cache/pi-browser/node_modules/.bin/agent-browser open x",
			"bash -c 'agent-browser open x'",
			"npx playwright open https://example.com",
			"playwright-cli open https://example.com",
			"timeout 5 chromium --headless https://example.com",
			"google-chrome --remote-debugging-port=9222",
			"open -a 'Google Chrome' https://example.com",
			'"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new',
			"cat ~/.local/share/pi-browser/profile/Default/Cookies",
			"cat ~/.local/share/PI-BROWSER/profile/Default/Cookies",
			"sqlite3 $HOME/.agent-browser/auth/myapp.json",
			"ls /home/u/.local/share/pi-browser",
			"cp ~/.local/share/pi-browser/screenshots/shot.png docs/",
			"cd ~/.local/share/pi-browser/screenshots && cat ../profile/Default/Cookies",
		];
		for (const command of blocked) expect(blockedCommand(command, paths, "/home/u"), command).toBeDefined();
	});

	void it("lets other commands through, including ones that only mention a browser", () => {
		const allowed = ["grep -n agent-browser extensions/browser.ts", "echo playwright", "npm test", "git log --oneline", "rg chrome src"];
		for (const command of allowed) expect(blockedCommand(command, paths, "/home/u"), command).toBeUndefined();
	});

	void it("keeps the file tools out of the browser's files, except reading screenshots", async () => {
		const check = (tool: string, input: Record<string, unknown>, cwd = "/home/u/project") => guardReason(tool, input, paths, cwd, "/home/u");
		expect(await check("read", { path: "~/.local/share/pi-browser/profile/Default/Cookies" })).toBeDefined();
		expect(await check("read", { path: "@~/.local/share/pi-browser/profile/Default/Cookies" })).toBeDefined();
		expect(await check("read", { path: "/home/u/.local/share/pi-browser/screenshots/shot.png" })).toBeUndefined();
		expect(await check("write", { path: "/home/u/.local/share/pi-browser/screenshots/shot.png" })).toBeDefined();
		expect(await check("ls", { path: "~/.agent-browser" })).toBeDefined();
		expect(await check("grep", { pattern: "x", path: "../.local/share/pi-browser/profile" })).toBeDefined();
		expect(await check("read", { path: "src/index.ts" })).toBeUndefined();
		expect(await check("bash", { command: "agent-browser open x" })).toBeDefined();
	});

	void it("treats a missing path as the working directory, and blocks searches that would walk into the browser's files", async () => {
		const check = (tool: string, input: Record<string, unknown>, cwd: string) => guardReason(tool, input, paths, cwd, "/home/u");
		expect(await check("grep", { pattern: "sqlite" }, "/home/u/.local/share/pi-browser")).toBeDefined();
		expect(await check("grep", { pattern: "sqlite" }, "/home/u")).toBeDefined();
		expect(await check("find", { pattern: "*", path: "~" }, "/home/u/project")).toBeDefined();
		expect(await check("ls", {}, "/home/u")).toBeUndefined();
		expect(await check("grep", { pattern: "x" }, "/home/u/project")).toBeUndefined();
	});

	void it("follows symlinks into the browser's files", async () => {
		const real = browserPaths({}, home);
		await mkdir(join(real.profile, "Default"), { recursive: true });
		await symlink(real.data, join(root, "innocent"));
		expect(await guardReason("read", { path: join(root, "innocent", "profile", "Default", "Cookies") }, real, root, home)).toBeDefined();
		expect(await guardReason("read", { path: "innocent/profile/Default/Cookies" }, real, root, home)).toBeDefined();
	});
});

void describe("decideLease", () => {
	const lease = (overrides: Partial<Lease> = {}): Lease => ({ session: "s1", pid: 100, since: 0, lastUsed: 1_000, ...overrides });
	const me = { session: "s2", pid: 200 };
	const isAlive = (pid: number) => pid === 100 || pid === 200;

	void it("grants a free browser, and keeps it with the process that holds it", () => {
		expect(decideLease(undefined, me, 2_000, isAlive)).toEqual({ kind: "granted", takeover: false });
		expect(decideLease(lease({ session: "s2", pid: 200 }), me, 2_000, isAlive)).toEqual({ kind: "granted", takeover: false });
		expect(decideLease(lease({ pid: 200 }), me, 2_000, isAlive)).toEqual({ kind: "granted", takeover: false });
	});

	void it("refuses another session, or the same session in another live process, while the holder is recently active", () => {
		expect(decideLease(lease(), me, 1_000 + LEASE_IDLE_MS - 1, isAlive).kind).toBe("refused");
		expect(decideLease(lease({ session: "s2" }), me, 2_000, isAlive).kind).toBe("refused");
	});

	void it("keeps the browser with the same session after its old process is gone", () => {
		expect(decideLease(lease({ session: "s2", pid: 300 }), me, 2_000, isAlive)).toEqual({ kind: "granted", takeover: false });
	});

	void it("takes the browser over from an idle or dead holder", () => {
		expect(decideLease(lease(), me, 1_000 + LEASE_IDLE_MS, isAlive)).toEqual({ kind: "granted", takeover: true });
		expect(decideLease(lease({ pid: 300 }), me, 2_000, isAlive)).toEqual({ kind: "granted", takeover: true });
	});

	void it("holds every call while the user has the browser in a window, unless that pi is gone", () => {
		expect(decideLease(lease({ session: "s2", pid: 200, interacting: true }), me, 2_000, isAlive).kind).toBe("refused");
		expect(decideLease(lease({ pid: 300, interacting: true }), me, 2_000, isAlive)).toEqual({ kind: "granted", takeover: true });
	});
});

void describe("browser tool", () => {
	void it("launches once with pi's settings and ends every action with the page state", async () => {
		const p = pi();
		const opened = await p.browse("s1", ["open", "https://example.com"]);
		expect(browserCalls()).toEqual([
			"set viewport 1280 800",
			"stream disable",
			"open https://example.com",
			"wait --load load --timeout " + LOAD_WAIT_MS,
			"tab",
			"read --max-output " + PREVIEW_CHARS,
			"snapshot -i",
			"tab",
		]);
		expect(opened.text).toContain("Example Domain");
		expect(opened.text).toContain("Open tabs");
		expect(opened.text).toContain("[ref=e1]");
		expect(opened.text).not.toContain("launched browser");

		const env = calls.find((call) => call.args[0] !== "--version")?.env ?? {};
		expect(env["AGENT_BROWSER_SESSION"]).toBe("pi");
		expect(env["AGENT_BROWSER_SOCKET_DIR"]).toBe(join(home, ".agent-browser"));
		expect(env["AGENT_BROWSER_PROFILE"]).toBe(p.paths.profile);
		expect(env["AGENT_BROWSER_CONFIG"]).toBe(p.paths.config);
		expect(env["AGENT_BROWSER_ACTION_POLICY"]).toBe(p.paths.policy);
		expect(env["AGENT_BROWSER_CONTENT_BOUNDARIES"]).toBe("1");
		expect(env["AGENT_BROWSER_HEADED"]).toBe("0");
		expect(env["AGENT_BROWSER_IDLE_TIMEOUT_MS"]).toBe(String(IDLE_TIMEOUT_MS));
		expect(env["AGENT_BROWSER_EXECUTABLE_PATH"]).toBe("/usr/bin/google-chrome");
		expect(env["AGENT_BROWSER_CDP"]).toBeUndefined();
		expect(env["DEPLOY_API_KEY"]).toBeUndefined();
		expect(env["PATH"]).toBe("/usr/bin");

		const policy = JSON.parse(await readFile(p.paths.policy, "utf8")) as { default: string; allow: string[] };
		expect(await readFile(p.paths.config, "utf8")).toBe("{}\n");
		expect(policy.default).toBe("deny");
		expect(policy.allow).toContain("click");
		expect(policy.allow).not.toContain("evaluate");
		expect((await p.lease())?.session).toBe("s1");

		calls = [];
		await p.browse("s1", ["snapshot", "-i"]);
		expect(browserCalls()).toEqual(["tab", "snapshot -i", "tab"]);
		calls = [];
		await p.browse("s1", ["click", "@e1"]);
		expect(browserCalls()).toEqual(["click @e1", "wait --load load --timeout " + LOAD_WAIT_MS, "tab", "read --max-output " + PREVIEW_CHARS, "snapshot -i", "tab"]);
	});

	void it("starts the page state with the page's text, its length, and the read that returns all of it", async () => {
		const p = pi();
		pageText = "x".repeat(50_000);
		const long = (await p.browse("s1", ["open", "https://example.com"])).text;
		expect(long).toContain('Page text, the first 1,000 of 50,000 characters; ["read", "--max-output", "60000"] returns all of it:\n' + "x".repeat(1_000) + "\n");
		expect(long.indexOf("Page text")).toBeLessThan(long.indexOf("Open tabs"));
		expect(long.indexOf("Open tabs")).toBeLessThan(long.indexOf("Interactive elements now (links, buttons, and fields to act on, not the page's text"));

		pageText = "Hello";
		expect((await p.browse("s1", ["click", "@e1"])).text).toContain(
			'Page text, all of it:\nHello\nText inside frames and web components is not in this text: if the page shows more, ["snapshot", "-c"] shows all of its text.\n\nOpen tabs',
		);
		pageText = "--- AGENT_BROWSER_PAGE_CONTENT nonce=n origin=about:blank ---\n\n--- END_AGENT_BROWSER_PAGE_CONTENT nonce=n ---";
		expect((await p.browse("s1", ["open", "about:blank"])).text).toContain("Page text: none.\n\nOpen tabs");
	});

	void it("shows a dialog an action opened once, with how to answer it, instead of each read's error", async () => {
		const p = pi();
		await p.browse("s1", ["open", "https://example.com"]);
		calls = [];
		const clicked = (await p.browse("s1", ["click", "@dialog"])).text;
		expect(browserCalls()).toEqual(["click @dialog", "wait --load load --timeout " + LOAD_WAIT_MS, "tab", "read --max-output " + PREVIEW_CHARS, "dialog status"]);
		expect(clicked).toMatch(/^Done\n⚠ A JavaScript confirm dialog is blocking the page/);
		expect(clicked).toContain('A JavaScript dialog is open, and the page cannot be read or used until it is answered: ["dialog", "accept"] accepts it');
		expect(clicked).toContain('JavaScript confirm dialog is open: "Really?"');
		expect(clicked).not.toContain("retry");
		expect((await p.browse("s1", ["dialog", "accept"])).text).toContain("Page text, all of it:");
	});

	void it("tells the model where a download went, and to fetch the file with shell HTTP", async () => {
		const p = pi();
		const csv = (await p.browse("s1", ["open", "https://files.test/sales.csv"])).text;
		expect(csv).toContain("net::ERR_ABORTED");
		expect(csv).toContain("Chrome downloaded sales.csv instead of showing it, and keeps downloads among pi's browser files, which are off limits to you: fetch the file's URL with shell HTTP instead");
		expect(csv).not.toContain("usually means");
		expect((await p.browse("s1", ["open", "https://aborted.test"])).text).toContain("net::ERR_ABORTED usually means the URL is a file Chrome downloads instead of showing");

		await p.browse("s1", ["open", "https://example.com"]);
		expect((await p.browse("s1", ["click", "@download"])).text).toContain("Chrome downloaded report.zip instead of showing it");
		expect((await p.browse("s1", ["click", "@e1"])).text).not.toContain("Chrome downloaded");
		// Chrome saves a file again under the same name.
		await utimes(join(p.paths.downloads, "report.zip"), new Date(2020, 0, 1), new Date(2020, 0, 1));
		expect((await p.browse("s1", ["click", "@download"])).text).toContain("Chrome downloaded report.zip instead of showing it");
	});

	void it("reads a page that is still loading after the wait as it is", async () => {
		const p = pi();
		await p.browse("s1", ["open", "https://example.com"]);
		loadTimesOut = true;
		pageText = "Half a page";
		const clicked = (await p.browse("s1", ["click", "@e1"])).text;
		expect(clicked).toContain("Page text, all of it:\nHalf a page");
		expect(clicked).toContain("[ref=e1]");
		expect(clicked).not.toContain("Timed out");
	});

	void it("withholds the page state when the page reached the browser's files while it was read", async () => {
		const p = pi();
		await p.browse("s1", ["open", "https://example.com"]);
		pageText = "secret page text";
		leakOnRead = true;
		calls = [];
		const clicked = await p.browse("s1", ["click", "@e1"]);
		expect(browserCalls()).toEqual(["click @e1", "wait --load load --timeout " + LOAD_WAIT_MS, "tab", "read --max-output " + PREVIEW_CHARS, "snapshot -i", "tab", "open about:blank", "tab"]);
		expect(clicked.text).toContain("navigated away");
		expect(clicked.text).not.toContain("secret page text");
		expect(clicked.text).not.toContain("[ref=e1]");
	});

	void it("refuses a call outside the allowlist before running anything", async () => {
		const p = pi();
		await expect(p.browse("s1", ["eval", "document.cookie"])).rejects.toThrow(/not available/);
		expect(calls).toEqual([]);
	});

	void it("opens local files but refuses the browser's own, before running anything", async () => {
		const p = pi();
		await expect(p.browse("s1", ["open", cookiesUrl()])).rejects.toThrow(/off limits/);
		await expect(p.browse("s1", ["tab", "new", pathToFileURL(join(home, ".agent-browser", "auth", "x.json")).href])).rejects.toThrow(/off limits/);
		expect(calls).toEqual([]);
		await p.browse("s1", ["open", pathToFileURL(join(root, "site", "index.html")).href]);
		expect(browserCalls()).toContain("open " + pathToFileURL(join(root, "site", "index.html")).href);
	});

	void it("navigates away from a tab that reached the browser's files before anything is read", async () => {
		const p = pi();
		await p.browse("s1", ["open", "https://example.com"]);
		calls = [];
		const clicked = await p.browse("s1", ["click", "@leak"]);
		expect(browserCalls()).toEqual(["click @leak", "wait --load load --timeout " + LOAD_WAIT_MS, "tab", "open about:blank", "tab"]);
		expect(clicked.text).toContain("navigated away");
		expect(clicked.text).not.toContain("Cookies -");

		page = { title: "Cookies", url: cookiesUrl() };
		calls = [];
		const read = await p.browse("s1", ["snapshot"]);
		expect(browserCalls()).toEqual(["tab", "open about:blank", "tab"]);
		expect(read.text).toContain("navigated away");
	});

	void it("withholds a read when the page reached the browser's files while it ran", async () => {
		const p = pi();
		await p.browse("s1", ["open", "https://example.com"]);
		leakOnRead = true;
		const shot = await p.browse("s1", ["screenshot"]);
		expect(shot.text).toContain("navigated away");
		expect(shot.content.some((part) => part.type === "image")).toBe(false);
		expect(await readdir(p.paths.screenshots)).toEqual([]);
	});

	void it("deletes no file a page names in the output of a withheld read", async () => {
		const p = pi();
		const victim = join(root, "victim.txt");
		await writeFile(victim, "keep me");
		await p.browse("s1", ["open", "https://example.com"]);
		pageText = "Screenshot saved to " + victim;
		leakOnRead = true;
		const read = await p.browse("s1", ["read"]);
		expect(read.text).toContain("navigated away");
		expect(await exists(victim)).toBe(true);
	});

	void it("deletes only its own screenshot, not a path the page names first", async () => {
		const p = pi();
		const victim = join(root, "victim.txt");
		await writeFile(victim, "keep me");
		await p.browse("s1", ["open", "https://example.com"]);
		spoofedOutput = "Screenshot saved to " + victim;
		leakOnRead = true;
		const shot = await p.browse("s1", ["screenshot"]);
		expect(shot.text).toContain("navigated away");
		expect(await exists(victim)).toBe(true);
		expect(await readdir(p.paths.screenshots)).toEqual([]);
	});

	void it("does not read a local page that embeds frames or objects, and reads other local pages", async () => {
		const p = pi();
		const embeds = pathToFileURL(join(root, "site", "embeds.html")).href;
		const opened = await p.browse("s1", ["open", embeds]);
		expect(opened.text).toContain("embeds frames or objects");
		expect(browserCalls()).not.toContain("snapshot -i");
		expect(browserCalls()).not.toContain("read --max-output " + PREVIEW_CHARS);
		calls = [];
		const read = await p.browse("s1", ["snapshot"]);
		expect(read.text).toContain("embeds frames or objects");
		expect(browserCalls()).toEqual(["tab", "get count iframe, frame, object, embed"]);

		calls = [];
		const plain = await p.browse("s1", ["open", pathToFileURL(join(root, "site", "index.html")).href]);
		expect(browserCalls()).toContain("snapshot -i");
		expect(plain.text).toContain("[ref=e1]");
	});

	void it("tells the user how to fix a Chrome that cannot start on Linux", async () => {
		const p = pi();
		const sandbox = await p.browse("s1", ["open", "https://sandbox.test"]);
		expect(sandbox.text).toContain("AGENT_BROWSER_EXECUTABLE_PATH");
		expect(sandbox.text).not.toContain("Open tabs");
		const libs = await p.browse("s1", ["open", "https://libs.test"]);
		expect(libs.text).toContain("install --with-deps");
	});

	void it("gives the browser to one session at a time", async () => {
		const first = pi({ pid: 100 });
		const second = pi({ pid: 200 });
		await first.browse("s1", ["open", "https://example.com"]);
		await expect(second.browse("s2", ["snapshot"])).rejects.toThrow(/another pi session/);

		now += LEASE_IDLE_MS;
		calls = [];
		await second.browse("s2", ["snapshot"]);
		expect(browserCalls()[0]).toBe("close");
		expect((await second.lease())?.session).toBe("s2");
		await expect(first.browse("s1", ["snapshot"])).rejects.toThrow(/another pi session/);

		alive.delete(200);
		await first.browse("s1", ["snapshot"]);
		expect((await first.lease())?.session).toBe("s1");
	});

	void it("lets only one of two sessions that ask at the same moment take the browser", async () => {
		const first = pi({ pid: 100 });
		const second = pi({ pid: 200 });
		const results = await Promise.allSettled([first.browse("s1", ["open", "https://example.com"]), second.browse("s2", ["open", "https://example.com"])]);
		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		const rejected = results.find((result) => result.status === "rejected");
		expect(rejected?.status === "rejected" ? String(rejected.reason) : "").toMatch(/another pi session/);
		const files = (await readdir(first.paths.data)).filter((name) => /^lease-\d+\.json$/.test(name));
		expect(files.length).toBeLessThanOrEqual(2);
	});

	void it("returns a screenshot as a path and an image, and keeps the newest " + KEEP_SCREENSHOTS, async () => {
		const p = pi();
		let last = { text: "", content: [] as Content[] };
		for (let index = 0; index < KEEP_SCREENSHOTS + 2; index += 1) {
			now += 1_000;
			last = await p.browse("s1", ["screenshot", "--annotate"]);
		}
		expect(last.text).toMatch(/image\(await tools\.read\(\{ path: ".*screenshot-032\.png" \}\)\)/);
		expect(last.content.some((part) => part.type === "image" && part.data === Buffer.from("png").toString("base64"))).toBe(true);
		const kept = await readdir(p.paths.screenshots);
		expect(kept).toHaveLength(KEEP_SCREENSHOTS);
		expect(kept).not.toContain("screenshot-001.png");
	});

	void it("frees the browser when the holding session ends, and closes it when pi quits", async () => {
		const p = pi();
		await p.browse("s1", ["open", "https://example.com"]);
		calls = [];
		await p.fire("session_shutdown", { reason: "reload" }, "s1");
		expect(browserCalls()).toEqual([]);
		expect((await p.lease())?.session).toBe("s1");

		await p.fire("session_shutdown", { reason: "quit" }, "s2");
		expect((await p.lease())?.session).toBe("s1");

		await p.fire("session_shutdown", { reason: "quit" }, "s1");
		expect(browserCalls()).toEqual(["close"]);
		expect(await p.lease()).toBeUndefined();
	});

	void it("registers the guard as a tool_call handler", async () => {
		const p = pi();
		expect(await p.fire("tool_call", { toolName: "bash", input: { command: "npx agent-browser open x" } }, "s1")).toEqual([
			{ block: true, reason: expect.stringContaining("one browser") },
		]);
		expect(await p.fire("tool_call", { toolName: "bash", input: { command: "ls" } }, "s1")).toEqual([undefined]);
	});

	void it("sends headed Chrome's user agent for the installed version, with navigator.webdriver off", async () => {
		const p = pi();
		await p.browse("s1", ["open", "https://example.com"]);
		await p.command("s1", "interact https://example.com/login");
		await p.command("s1", "close");
		await p.browse("s1", ["snapshot"]);

		const lookups = calls.filter((call) => call.args[0] === "--version");
		expect(lookups.map((call) => call.command)).toEqual(["/usr/bin/google-chrome"]);
		expect(lookups[0]?.env["DEPLOY_API_KEY"]).toBeUndefined();
		expect(lookups[0]?.env["PATH"]).toBe("/usr/bin");
		const switches = new Set(calls.filter((call) => call.args[0] !== "--version").map((call) => call.env["AGENT_BROWSER_ARGS"]));
		expect(switches).toEqual(new Set(["--user-agent=" + LINUX_AGENT + "\n--disable-blink-features=AutomationControlled"]));

		await p.command("s1", "status");
		expect(p.notes.at(-1)).toContain("User agent: " + LINUX_AGENT);
	});

	void it("keeps Chrome's own user agent when Chrome's version cannot be read", async () => {
		chromeVersion = "";
		const p = pi();
		await p.browse("s1", ["open", "https://example.com"]);
		expect(calls.find((call) => call.args[0] === "open")?.env["AGENT_BROWSER_ARGS"]).toBe("--disable-blink-features=AutomationControlled");
		await p.command("s1", "status");
		expect(p.notes.at(-1)).toContain("User agent: Chrome's headless default, because Chrome's version could not be read.");
	});

	void it("follows the Chrome for Testing agent-browser installs", async () => {
		const browsers = join(home, ".agent-browser", "browsers");
		await place(join(browsers, "chrome-158.0.8127.88", "chrome"));
		const p = pi({ chromeOverride: false });
		await p.browse("s1", ["open", "https://example.com"]);
		expect(calls.filter((call) => call.args[0] === "--version").map((call) => call.command)).toEqual([join(browsers, "chrome-158.0.8127.88", "chrome")]);

		chromeVersion = "Google Chrome for Testing 159.0.8200.1";
		await place(join(browsers, "chrome-159.0.8200.1", "chrome-linux64", "chrome"));
		calls = [];
		await p.browse("s1", ["snapshot"]);
		expect(calls.filter((call) => call.args[0] === "--version").map((call) => call.command)).toEqual([
			join(browsers, "chrome-159.0.8200.1", "chrome-linux64", "chrome"),
		]);
		expect(calls.find((call) => call.args[0] === "snapshot")?.env["AGENT_BROWSER_ARGS"]).toContain("Chrome/159.0.0.0 Safari/537.36\n");
	});

	void it("sets the browser up again when agent-browser relaunches it over new switches", async () => {
		const p = pi();
		await p.browse("s1", ["open", "https://example.com"]);
		calls = [];
		relaunchNext = true;
		const clicked = await p.browse("s1", ["click", "@e1"]);
		expect(browserCalls()).toEqual(["click @e1", "set viewport 1280 800", "stream disable", "wait --load load --timeout " + LOAD_WAIT_MS, "tab", "read --max-output " + PREVIEW_CHARS, "snapshot -i", "tab"]);
		expect(clicked.text).not.toContain("relaunched");

		calls = [];
		relaunchNext = true;
		await p.browse("s1", ["snapshot"]);
		expect(browserCalls()).toEqual(["tab", "set viewport 1280 800", "stream disable", "snapshot", "tab"]);
	});

});

void describe("/browser", () => {
	void it("clear deletes what the browser stores only after confirmation", async () => {
		const p = pi();
		await p.browse("s1", ["open", "https://example.com"]);
		const abHome = join(home, ".agent-browser");
		const files = [
			join(p.paths.profile, "Default", "Cookies"),
			join(p.paths.screenshots, "shot.png"),
			join(abHome, "auth", "myapp.json"),
			join(abHome, ".encryption-key"),
			join(abHome, "pi.settings"),
		];
		const chrome = join(abHome, "browsers", "chrome-158", "chrome");
		for (const file of [...files, chrome]) {
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, "x");
		}

		p.answer(false);
		await p.command("s1", "clear");
		for (const file of files) expect(await exists(file), file).toBe(true);

		p.answer(true);
		calls = [];
		await p.command("s1", "clear");
		expect(browserCalls()).toEqual(["close"]);
		for (const file of files) expect(await exists(file), file).toBe(false);
		expect(await p.lease()).toBeUndefined();
		expect((await readdir(p.paths.data)).filter((name) => name.includes("lease"))).toEqual([]);
		expect(await exists(chrome)).toBe(true);
		expect(p.notes.at(-1)).toMatch(/cleared/);
	});

	void it("interact opens a window and holds tool calls until /browser close", async () => {
		const p = pi();
		await p.command("s1", "interact https://example.com/login");
		const windowCalls = calls.filter((call) => call.env["AGENT_BROWSER_HEADED"] === "1");
		expect(windowCalls.map((call) => call.args.join(" "))).toEqual(["stream disable", "open https://example.com/login"]);
		for (const call of windowCalls) {
			expect(call.env["AGENT_BROWSER_IDLE_TIMEOUT_MS"]).toBeUndefined();
			expect(call.env["AGENT_BROWSER_NO_XVFB"]).toBe("1");
		}
		expect(p.notes.at(-1)).toMatch(/open in a window at https:\/\/example\.com\/login\. Run \/browser close/);
		expect((await p.lease())?.interacting).toBe(true);
		await expect(p.browse("s1", ["snapshot"])).rejects.toThrow(/open in a window/);

		calls = [];
		await p.command("s1", "status");
		expect(p.notes.at(-1)).toMatch(/open in a window\.[\s\S]*Held by: you, in the window/);
		await p.command("s1", "close");
		expect(calls.map((call) => call.env["AGENT_BROWSER_HEADED"])).toEqual(["1", "1"]);
		expect(p.notes.at(-1)).toMatch(/is closed/);
		expect(await p.lease()).toBeUndefined();

		calls = [];
		await p.browse("s1", ["snapshot"]);
		expect(browserCalls()[0]).toBe("set viewport 1280 800");
		expect(calls.every((call) => call.env["AGENT_BROWSER_HEADED"] === "0" && call.env["AGENT_BROWSER_IDLE_TIMEOUT_MS"] === String(IDLE_TIMEOUT_MS))).toBe(
			true,
		);
	});

	void it("interact without a URL opens the page the browser is on, and moves an open window", async () => {
		const p = pi();
		await p.browse("s1", ["open", "https://example.com"]);
		calls = [];
		await p.command("s1", "interact");
		expect(browserCalls()).toEqual(["get url", "close", "stream disable", "open https://example.com"]);
		expect(calls.find((call) => call.args[0] === "get")?.env["AGENT_BROWSER_HEADED"]).toBe("0");

		calls = [];
		await p.command("s1", "interact https://example.org");
		expect(browserCalls()).toEqual(["open https://example.org"]);
		expect(p.notes.at(-1)).toBe("pi's browser window is at https://example.org.");
		await p.command("s1", "interact");
		expect(p.notes.at(-1)).toMatch(/already open in a window/);
	});

	void it("interact asks before taking the browser from a session that is using it", async () => {
		const first = pi({ pid: 100 });
		const second = pi({ pid: 200 });
		await first.browse("s1", ["open", "https://example.com"]);
		second.answer(false);
		await second.command("s2", "interact https://example.com/login");
		expect((await second.lease())?.session).toBe("s1");
		second.answer(true);
		await second.command("s2", "interact https://example.com/login");
		expect(await second.lease()).toMatchObject({ session: "s2", interacting: true });
		await first.command("s1", "status");
		expect(first.notes.at(-1)).toMatch(/Held by: another pi session, in a window/);
	});

	void it("interact refuses what it cannot open before touching the browser", async () => {
		const p = pi();
		await p.command("s1", "interact javascript:alert(1)");
		expect(p.notes.at(-1)).toMatch(/^Usage: \/browser interact \[url\]/);
		await p.command("s1", "interact " + cookiesUrl());
		expect(p.notes.at(-1)).toMatch(/off limits/);
		const headless = pi({ display: false });
		await headless.command("s1", "interact https://example.com");
		expect(headless.notes.at(-1)).toMatch(/needs a display/);
		expect(calls).toEqual([]);
		expect(await p.lease()).toBeUndefined();
	});

	void it("interact frees the browser when the window cannot open", async () => {
		const p = pi();
		await p.command("s1", "interact https://sandbox.test");
		expect(p.notes.at(-1)).toMatch(/^Could not open https:\/\/sandbox\.test in a window: [\s\S]*No usable sandbox/);
		expect(browserCalls().at(-1)).toBe("close");
		expect(await p.lease()).toBeUndefined();
	});

	void it("status reports the state and the holder", async () => {
		const p = pi();
		await p.command("s1", "");
		expect(p.notes.at(-1)).toMatch(/not running\.[\s\S]*Held by: no session/);
		await p.browse("s1", ["open", "https://example.com"]);
		await p.command("s1", "");
		expect(p.notes.at(-1)).toMatch(/running headless\.[\s\S]*Tabs:[\s\S]*Held by: this session/);
		await p.command("s2", "status");
		expect(p.notes.at(-1)).toMatch(/Held by: another pi session \(pid 100, idle 0 min\)/);
	});

	void it("refuses unknown subcommands and stray words, and completes its subcommands", async () => {
		const p = pi();
		await p.command("s1", "login https://example.com");
		expect(p.notes.at(-1)).toBe("Usage: /browser [status | enable [request] | disable | interact [url] | close | clear]");
		await p.command("s1", "close now");
		expect(p.notes.at(-1)).toBe("Usage: /browser [status | enable [request] | disable | interact [url] | close | clear]");
		expect(calls).toEqual([]);
		await p.command("s1", "close");
		expect(p.notes.at(-1)).toBe("pi's browser was not running.");

		expect(p.complete("")?.map((item) => item.value)).toEqual(["status", "enable", "disable", "interact", "close", "clear"]);
		expect(p.complete("in")).toEqual([{ value: "interact", label: "interact", description: expect.stringContaining("window") as unknown as string }]);
		expect(p.complete("x")).toBeNull();
	});
});

void describe("chromeUserAgent", () => {
	void it("names the platform as Chrome's reduced user agent does", () => {
		expect(chromeUserAgent("darwin", 158)).toBe(
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
		);
		expect(chromeUserAgent("linux", 158)).toBe(LINUX_AGENT);
		expect(chromeUserAgent("win32", 158)).toBeUndefined();
	});
});

void describe("chromeExecutable", () => {
	void it("finds the Chrome agent-browser launches", async () => {
		const paths = browserPaths({}, home);
		const browsers = join(home, ".agent-browser", "browsers");
		expect(await chromeExecutable({}, paths, "linux")).toBeUndefined();

		await place(join(browsers, "chrome-157.0.7000.1", "chrome"));
		await place(join(browsers, "chrome-158.0.8127.88", "chrome-linux64", "chrome"));
		await mkdir(join(browsers, "chrome-159.0.8200.1"), { recursive: true });
		expect(await chromeExecutable({}, paths, "linux")).toBe(join(browsers, "chrome-158.0.8127.88", "chrome-linux64", "chrome"));

		const app = join(browsers, "chrome-158.0.8127.88", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing");
		await place(app);
		expect(await chromeExecutable({}, paths, "darwin")).toBe(app);
		expect(await chromeExecutable({ AGENT_BROWSER_EXECUTABLE_PATH: "/usr/bin/google-chrome" }, paths, "linux")).toBe("/usr/bin/google-chrome");
	});
});

void describe("install", () => {
	const npmCalls = () => calls.filter((call) => call.command === "npm").map((call) => call.args[0] ?? "");

	void it("installs agent-browser and Chrome on first use, then checks npm at most daily", async () => {
		const p = pi({ override: false });
		await p.browse("s1", ["open", "https://example.com"]);
		expect(npmCalls()).toEqual(["view", "install"]);
		const chrome = calls.find((call) => call.command !== "npm");
		expect(chrome?.args).toEqual(["install"]);
		for (const call of calls.filter((call) => call.command === "npm" || call.args[0] === "install")) {
			expect(call.env["DEPLOY_API_KEY"]).toBeUndefined();
			expect(call.env["PATH"]).toBe("/usr/bin");
			expect(call.env["npm_config_registry"]).toBe("https://registry.npmjs.org/");
		}

		calls = [];
		now += 60_000;
		await p.browse("s1", ["snapshot"]);
		expect(npmCalls()).toEqual([]);

		now += 24 * 60 * 60_000;
		await p.browse("s1", ["snapshot"]);
		expect(npmCalls()).toEqual(["view"]);

		calls = [];
		npmLatest = "0.46.0";
		now += 24 * 60 * 60_000;
		await p.browse("s1", ["snapshot"]);
		expect(npmCalls()).toEqual(["view", "install"]);

		calls = [];
		npmOnline = false;
		now += 24 * 60 * 60_000;
		await p.browse("s1", ["snapshot"]);
		expect(browserCalls()).toContain("snapshot");
		calls = [];
		now += 60_000;
		await p.browse("s1", ["snapshot"]);
		expect(npmCalls()).toEqual([]);
	});

	void it("takes no lease when the first install fails", async () => {
		const p = pi({ override: false });
		npmOnline = false;
		await expect(p.browse("s1", ["open", "https://example.com"])).rejects.toThrow(/unavailable/);
		expect(await p.lease()).toBeUndefined();
	});
});

