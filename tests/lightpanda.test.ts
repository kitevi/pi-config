import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServerConfig } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type BrowserDeps, SERVER_NAME, assetName, binaryPath, browserNamespace, register, serverConfig } from "../extensions/lightpanda.ts";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const LATEST_API = "https://api.github.com/repos/lightpanda-io/browser/releases/latest";
const DOWNLOADS = "https://github.com/lightpanda-io/browser/releases/download";
const ASSET = "lightpanda-x86_64-linux";
const DAY_MS = 24 * 60 * 60 * 1000;

let root: string;
let home: string;
let store: string;
let builds: Map<string, Buffer>;
let digests: Map<string, string>;
let latest: string;
let offline: boolean;
let requests: string[];
let registrations: Array<[string, McpServerConfig]>;
let now: number;

interface Pending {
	namespace: { name: string };
	ready: Promise<void>;
}

/**
 * pi's pending namespaces as the loader keeps them, and its MCP extension declaring a registered server's namespace
 * pending until `connected` settles.
 */
function fakePi(handlers: Map<string, (event: unknown, ctx: unknown) => void>, connected: Promise<void> = Promise.resolve()) {
	const pending = new Map<string, Pending>();
	const pi = {
		pending,
		on: (event: string, handler: (event: unknown, ctx: unknown) => void) => {
			handlers.set(event, handler);
		},
		registerPendingNamespace: (namespace: { name: string }, ready: Promise<unknown>) => {
			const entry = { namespace, ready: ready.then(() => undefined) };
			pending.set(namespace.name, entry);
			const end = () => {
				if (pending.get(namespace.name) === entry) pending.delete(namespace.name);
			};
			entry.ready.then(end, end);
		},
		getPendingNamespaces: () => [...pending.values()],
		registerMcpServer: (name: string, config: McpServerConfig) => {
			registrations.push([name, config]);
			// The MCP extension starts connecting on a later tick.
			setTimeout(() => pi.registerPendingNamespace({ name: `mcp__${name}` }, connected), 0);
		},
	};
	return pi;
}

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
const assetUrl = (tag: string): string => `${DOWNLOADS}/${tag}/${ASSET}`;
const build = (tag: string): string => `#!/bin/sh\necho ${tag}\n`;

/** GitHub's latest-release answer, with the build for another platform first, and the builds themselves. */
const fakeFetch: BrowserDeps["fetch"] = async (url) => {
	requests.push(url);
	if (offline) throw new TypeError("fetch failed");
	if (url === LATEST_API) {
		const bytes = builds.get(latest);
		const assets = bytes
			? [
					{ name: "lightpanda-aarch64-macos", browser_download_url: `${DOWNLOADS}/${latest}/lightpanda-aarch64-macos`, digest: `sha256:${"0".repeat(64)}` },
					{ name: ASSET, browser_download_url: assetUrl(latest), digest: digests.get(latest) ?? `sha256:${sha256(bytes)}` },
				]
			: [];
		return new Response(JSON.stringify({ tag_name: latest, prerelease: false, assets }));
	}
	for (const [tag, bytes] of builds) {
		if (url === assetUrl(tag)) return new Response(new Uint8Array(bytes));
	}
	return new Response("Not Found", { status: 404 });
};

/** Publishes a release as the latest one; `digest` replaces the digest GitHub lists for its build. */
function publish(tag: string, digest?: string): void {
	builds.set(tag, Buffer.from(build(tag)));
	if (digest !== undefined) digests.set(tag, digest);
	latest = tag;
}

/** A pi process: loads the extension, then starts a session and waits for the extension's background work. */
async function session(
	options: { platform?: string; arch?: string; onRegisteredAtStart?: (count: number) => void; onPendingAtStart?: (pending: Pending[]) => void } = {},
): Promise<Array<[string, string]>> {
	const notices: Array<[string, string]> = [];
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const pi = fakePi(handlers);
	const extension = register(pi as never, {
		fetch: fakeFetch,
		platform: options.platform ?? "linux",
		arch: options.arch ?? "x64",
		home,
		now: () => now,
	});
	registrations = [];
	handlers.get("session_start")?.({ type: "session_start" }, { ui: { notify: (message: string, type: string) => notices.push([type, message]) } });
	options.onRegisteredAtStart?.(registrations.length);
	options.onPendingAtStart?.(pi.getPendingNamespaces());
	await extension.settled();
	return notices;
}

const storeEntries = (): Promise<string[]> =>
	readdir(store).then(
		(names) => names.sort(),
		(): string[] => [],
	);

void describe("lightpanda", () => {
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "lightpanda-"));
		home = join(root, "home");
		store = join(home, ".cache", "pi-lightpanda");
		builds = new Map();
		digests = new Map();
		latest = "1.0.6";
		offline = false;
		requests = [];
		registrations = [];
		now = Date.UTC(2026, 10, 28);
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	void it("maps each platform to Lightpanda's build", () => {
		expect(assetName("darwin", "arm64")).toBe("lightpanda-aarch64-macos");
		expect(assetName("darwin", "x64")).toBe("lightpanda-x86_64-macos");
		expect(assetName("linux", "arm64")).toBe("lightpanda-aarch64-linux");
		expect(assetName("linux", "x64")).toBe("lightpanda-x86_64-linux");
		expect(assetName("win32", "x64")).toBeUndefined();
		expect(assetName("linux", "ia32")).toBeUndefined();
	});

	void it("defines the browser MCP server config and keeps mcp.json free of an override", async () => {
		const config = JSON.parse(await readFile(join(repoRoot, "mcp.json"), "utf8")) as { mcpServers: Record<string, unknown> };
		expect(config.mcpServers[SERVER_NAME]).toBeUndefined();
		expect(serverConfig(binaryPath("~"))).toEqual({
			description:
				"pi's headless browser (Lightpanda): opens pages that need JavaScript, acts on them, and returns their text, links, and wireframe screenshots.",
			command: "~/.cache/pi-lightpanda/lightpanda",
			args: ["mcp"],
			env: { LIGHTPANDA_DISABLE_TELEMETRY: "true", LIGHTPANDA_DISABLE_CORE_DUMP: "1" },
			exposure: "codemode",
			toolExposure: { search: "hidden", classify: "hidden", acceptCookies: "hidden", login: "hidden" },
		});
	});

	void it("installs the latest release on first start and registers the server only after the binary lands", async () => {
		publish("1.0.6");
		let registeredAtStart = -1;
		const notices = await session({
			onRegisteredAtStart: (count) => {
				registeredAtStart = count;
			},
		});

		expect(registeredAtStart).toBe(0);
		expect(registrations).toEqual([[SERVER_NAME, serverConfig(binaryPath(home))]]);
		expect(requests).toEqual([LATEST_API, assetUrl("1.0.6")]);
		expect(await readFile(binaryPath(home), "utf8")).toBe(build("1.0.6"));
		expect((await stat(binaryPath(home))).mode & 0o777).toBe(0o755);
		expect(await readFile(join(store, "version"), "utf8")).toBe("1.0.6\n");
		expect(await readFile(join(store, "checked-at"), "utf8")).toBe(`${now / 1000}\n`);
		expect(notices).toEqual([
			["info", "Installing Lightpanda 1.0.6 for pi's browser..."],
			["info", "Lightpanda 1.0.6 is installed; pi's browser is ready."],
		]);
		expect(await storeEntries()).toEqual(["checked-at", "lightpanda", "version"]);
	});

	void it("keeps the browser's namespace pending during a first install until the MCP server's own connect ends", async () => {
		publish("1.0.6");
		const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
		let connect!: () => void;
		const pi = fakePi(handlers, new Promise<void>((resolve) => (connect = resolve)));
		const extension = register(pi as never, { fetch: fakeFetch, platform: "linux", arch: "x64", home, now: () => now });
		handlers.get("session_start")?.({ type: "session_start" }, { ui: { notify: () => undefined } });

		const [ours] = pi.getPendingNamespaces();
		expect(pi.getPendingNamespaces().map(({ namespace }) => namespace)).toEqual([browserNamespace()]);
		let settled = false;
		void ours?.ready.then(() => (settled = true));
		await extension.settled();
		await new Promise((resolve) => setTimeout(resolve, 200));

		expect(registrations).toHaveLength(1);
		expect(pi.getPendingNamespaces()).toEqual([{ namespace: { name: "mcp__browser" }, ready: expect.any(Promise) }]);
		expect(settled).toBe(false);
		connect();
		await ours?.ready;
		expect(pi.getPendingNamespaces()).toEqual([]);
	});

	void it("declares no pending namespace when Lightpanda is already installed", async () => {
		publish("1.0.6");
		await session();
		let pendingAtStart: Pending[] = [];
		await session({ onPendingAtStart: (pending) => (pendingAtStart = pending) });
		expect(pendingAtStart).toEqual([]);
	});

	void it("registers the installed binary at session start, checks at most once a day, and updates for the next session", async () => {
		publish("1.0.5");
		await session();
		requests = [];

		now += DAY_MS - 1000;
		let registeredAtStart = 0;
		expect(
			await session({
				onRegisteredAtStart: (count) => {
					registeredAtStart = count;
				},
			}),
		).toEqual([]);
		expect(registeredAtStart).toBe(1);
		expect(registrations).toEqual([[SERVER_NAME, serverConfig(binaryPath(home))]]);
		expect(requests).toEqual([]);

		now += 1000;
		publish("1.0.6");
		expect(await session()).toEqual([["info", "Lightpanda 1.0.6 is installed; pi's browser uses it from the next session."]]);
		expect(registrations).toEqual([[SERVER_NAME, serverConfig(binaryPath(home))]]);
		expect(requests).toEqual([LATEST_API, assetUrl("1.0.6")]);
		expect(await readFile(binaryPath(home), "utf8")).toBe(build("1.0.6"));
		expect(await readFile(join(store, "version"), "utf8")).toBe("1.0.6\n");

		now += DAY_MS;
		requests = [];
		expect(await session()).toEqual([]);
		expect(requests).toEqual([LATEST_API]);
		expect(await readFile(join(store, "checked-at"), "utf8")).toBe(`${now / 1000}\n`);
	});

	void it("refuses a build that does not match its digest, does not register the server, and tries again next session", async () => {
		publish("1.0.6", `sha256:${"f".repeat(64)}`);
		let browser: Pending | undefined;
		expect(await session({ onPendingAtStart: ([pending]) => (browser = pending) })).toEqual([
			["info", "Installing Lightpanda 1.0.6 for pi's browser..."],
			[
				"warning",
				`pi's browser is unavailable: Lightpanda could not be installed (${assetUrl("1.0.6")} does not match its SHA-256 digest). The next session tries again.`,
			],
		]);
		expect(registrations).toEqual([]);
		expect(await storeEntries()).toEqual([]);
		await expect(browser?.ready).rejects.toThrow(
			`Lightpanda could not be installed (${assetUrl("1.0.6")} does not match its SHA-256 digest)`,
		);

		digests.clear();
		await session();
		expect(registrations).toEqual([[SERVER_NAME, serverConfig(binaryPath(home))]]);
		expect(await readFile(binaryPath(home), "utf8")).toBe(build("1.0.6"));
	});

	void it("refuses a release that lists no digest for the build", async () => {
		publish("1.0.6", "");
		expect(await session()).toEqual([
			[
				"warning",
				`pi's browser is unavailable: Lightpanda could not be installed (GitHub lists no SHA-256 digest for ${ASSET} of Lightpanda 1.0.6). The next session tries again.`,
			],
		]);
		expect(registrations).toEqual([]);
		expect(requests).toEqual([LATEST_API]);
	});

	void it("keeps the installed release when an update fails, and looks again a day later", async () => {
		publish("1.0.5");
		await session();

		now += DAY_MS;
		publish("1.0.6", `sha256:${"f".repeat(64)}`);
		requests = [];
		expect(await session()).toEqual([]);
		expect(registrations).toEqual([[SERVER_NAME, serverConfig(binaryPath(home))]]);
		expect(requests).toEqual([LATEST_API, assetUrl("1.0.6")]);
		expect(await readFile(binaryPath(home), "utf8")).toBe(build("1.0.5"));

		offline = true;
		requests = [];
		expect(await session()).toEqual([]);
		expect(registrations).toEqual([[SERVER_NAME, serverConfig(binaryPath(home))]]);
		expect(requests).toEqual([]);

		now += DAY_MS;
		expect(await session()).toEqual([]);
		expect(registrations).toEqual([[SERVER_NAME, serverConfig(binaryPath(home))]]);
		expect(requests).toEqual([LATEST_API]);
		expect(await readFile(binaryPath(home), "utf8")).toBe(build("1.0.5"));
	});

	void it("warns when nothing is installed and GitHub cannot be reached", async () => {
		offline = true;
		expect(await session()).toEqual([
			["warning", "pi's browser is unavailable: Lightpanda could not be installed (fetch failed). The next session tries again."],
		]);
		expect(registrations).toEqual([]);
		expect(await storeEntries()).toEqual([]);
	});

	void it("downloads once for sessions that start together", async () => {
		publish("1.0.6");
		const notices: Array<[string, string]> = [];
		const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
		const pi = fakePi(handlers);
		const extension = register(pi as never, { fetch: fakeFetch, platform: "linux", arch: "x64", home, now: () => now });
		const ctx = { ui: { notify: (message: string, type: string) => notices.push([type, message]) } };
		handlers.get("session_start")?.({ type: "session_start" }, ctx);
		handlers.get("session_start")?.({ type: "session_start" }, ctx);
		await extension.settled();
		await Promise.all(pi.getPendingNamespaces().map(({ ready }) => ready));

		expect(requests).toEqual([LATEST_API, assetUrl("1.0.6")]);
		expect(registrations).toEqual([[SERVER_NAME, serverConfig(binaryPath(home))]]);
		expect(notices).toHaveLength(2);
	});

	void it("does not register the server after the session shut down during a first install", async () => {
		publish("1.0.6");
		const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
		const pi = fakePi(handlers);
		const extension = register(pi as never, { fetch: fakeFetch, platform: "linux", arch: "x64", home, now: () => now });
		handlers.get("session_start")?.({ type: "session_start" }, { ui: { notify: () => undefined } });
		const [browser] = pi.getPendingNamespaces();
		handlers.get("session_shutdown")?.({ type: "session_shutdown" }, {});
		await extension.settled();

		expect(await readFile(binaryPath(home), "utf8")).toBe(build("1.0.6"));
		expect(registrations).toEqual([]);
		await expect(browser?.ready).rejects.toThrow("the session ended before Lightpanda was installed");
	});

	void it("sweeps downloads a dead run left behind", async () => {
		publish("1.0.6");
		await mkdir(store, { recursive: true });
		const dead = join(store, ".install-dead");
		const live = join(store, ".install-live");
		await writeFile(dead, "partial");
		await writeFile(live, "partial");
		await utimes(dead, (now - 2 * 60 * 60 * 1000) / 1000, (now - 2 * 60 * 60 * 1000) / 1000);
		await utimes(live, (now - 60 * 1000) / 1000, (now - 60 * 1000) / 1000);

		await session();
		expect(await storeEntries()).toEqual([".install-live", "checked-at", "lightpanda", "version"]);
	});

	void it("warns on a platform Lightpanda publishes no build for, without downloading", async () => {
		expect(await session({ platform: "win32", arch: "x64" })).toEqual([
			["warning", "pi's browser is unavailable: Lightpanda publishes no build for win32 on x64."],
		]);
		expect(registrations).toEqual([]);
		expect(requests).toEqual([]);
	});
});
