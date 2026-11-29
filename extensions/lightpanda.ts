/**
 * Registers pi's headless browser, Lightpanda (https://lightpanda.io), as the
 * MCP server "browser" (`~/.cache/pi-lightpanda/lightpanda mcp`) and keeps the
 * binary installed and current. Lightpanda maintains the browser, the server,
 * and the tool descriptions the model reads. Spec: docs/browser.md.
 *
 * When a session starts, the extension registers the server right away if the
 * binary is already installed, then checks GitHub for Lightpanda's latest
 * release at most once a day in the background. It downloads the build for the
 * platform, verifies it against the SHA-256 digest GitHub lists for it, and
 * renames it over the binary: on a first install the server is registered and
 * connects as soon as the download lands, while sessions already running keep
 * the binary they started and use the new release from the next session.
 * Reconciliation stays offline.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, McpServerConfig } from "@earendil-works/pi-coding-agent";

export const SERVER_NAME = "browser";

const LATEST_RELEASE_API = "https://api.github.com/repos/lightpanda-io/browser/releases/latest";
const RELEASE_DOWNLOADS = "https://github.com/lightpanda-io/browser/releases/download/";
/** Release tags such as `1.0.6` and `1.0.6-rc1`. */
const TAG_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;
const DIGEST_PATTERN = /^sha256:([0-9a-f]{64})$/i;
const CHECK_INTERVAL_SECONDS = 24 * 60 * 60;
const CHECK_TIMEOUT_MS = 15_000;
/** A build is about 90 MB. */
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
/** A download this old belongs to a run that died; it is swept. */
const STALE_WORK_MS = 60 * 60 * 1000;

const CPU_BY_ARCH: Readonly<Record<string, string>> = {
	arm64: "aarch64",
	x64: "x86_64",
};

const OS_BY_PLATFORM: Readonly<Record<string, string>> = {
	darwin: "macos",
	linux: "linux",
};

/** Where the extension installs the Lightpanda binary. */
export function binaryPath(home: string): string {
	return join(home, ".cache", "pi-lightpanda", "lightpanda");
}

/** The release asset for a Node `process.platform` and `process.arch`. */
export function assetName(platform: string, arch: string): string | undefined {
	const cpu = CPU_BY_ARCH[arch];
	const os = OS_BY_PLATFORM[platform];
	return cpu && os ? `lightpanda-${cpu}-${os}` : undefined;
}

/** The MCP server configuration registered as `browser` once the binary is installed. */
export function serverConfig(command: string): McpServerConfig {
	return {
		description:
			"pi's headless browser (Lightpanda): opens pages that need JavaScript, acts on them, and returns their text, links, and wireframe screenshots.",
		command,
		args: ["mcp"],
		env: {
			LIGHTPANDA_DISABLE_TELEMETRY: "true",
			LIGHTPANDA_DISABLE_CORE_DUMP: "1",
		},
		exposure: "codemode",
		toolExposure: {
			search: "hidden",
			classify: "hidden",
			acceptCookies: "hidden",
			login: "hidden",
		},
	};
}

/** What the extension reaches outside itself; tests replace it. */
export interface BrowserDeps {
	fetch: (url: string, init: { signal: AbortSignal; headers?: Record<string, string> }) => Promise<Response>;
	platform: string;
	arch: string;
	home: string;
	/** Milliseconds since the epoch. */
	now: () => number;
}

type Notify = (message: string, type: "info" | "warning") => void;

interface Release {
	tag: string;
	url: string;
	/** Lowercase hex SHA-256 of the asset. */
	digest: string;
}

export default function lightpanda(pi: ExtensionAPI): void {
	register(pi, {
		fetch: (url, init) => fetch(url, init),
		platform: process.platform,
		arch: process.arch,
		home: homedir(),
		now: () => Date.now(),
	});
}

/** Installs or updates Lightpanda when a session starts; `settled` resolves once that background work is done. */
export function register(pi: ExtensionAPI, deps: BrowserDeps): { settled: () => Promise<void> } {
	const asset = assetName(deps.platform, deps.arch);
	const binary = binaryPath(deps.home);
	let active = false;
	let pending: Promise<void> | undefined;

	const registerServer = (): void => {
		if (active) pi.registerMcpServer(SERVER_NAME, serverConfig(binary));
	};

	pi.on("session_start", (_event, ctx) => {
		active = true;
		const notify: Notify = (message, type) => ctx.ui.notify(message, type);
		if (!asset) {
			notify(`pi's browser is unavailable: Lightpanda publishes no build for ${deps.platform} on ${deps.arch}.`, "warning");
			return;
		}
		if (existsSync(binary)) registerServer();
		// Not awaited: a download must not hold up the session.
		pending ??= update(binary, asset, deps, registerServer, notify).finally(() => {
			pending = undefined;
		});
	});

	pi.on("session_shutdown", () => {
		active = false;
	});

	return {
		settled: async () => {
			await pending;
		},
	};
}

/** Installs Lightpanda, or its newer release, after checking GitHub at most once a day. */
async function update(
	binary: string,
	asset: string,
	deps: BrowserDeps,
	registerServer: () => void,
	notify: Notify,
): Promise<void> {
	const store = dirname(binary);
	const installed = existsSync(binary);
	if (installed && !(await checkDue(store, deps.now()))) return;
	try {
		const release = await latestRelease(deps, asset);
		if (!installed || release.tag !== (await readTag(join(store, "version")))) {
			if (!installed) notify(`Installing Lightpanda ${release.tag} for pi's browser...`, "info");
			await install(binary, release, deps);
			if (!installed) registerServer();
			notify(
				installed
					? `Lightpanda ${release.tag} is installed; pi's browser uses it from the next session.`
					: `Lightpanda ${release.tag} is installed; pi's browser is ready.`,
				"info",
			);
		}
	} catch (error) {
		if (!installed) {
			notify(
				`pi's browser is unavailable: Lightpanda could not be installed (${errorMessage(error)}). The next session tries again.`,
				"warning",
			);
			return;
		}
		// GitHub unreachable or the download refused: keep the installed release and look again in a day.
	}
	await writeAtomically(join(store, "checked-at"), `${Math.floor(deps.now() / 1000)}\n`);
	await sweep(store, deps.now());
}

async function latestRelease(deps: BrowserDeps, asset: string): Promise<Release> {
	const response = await deps.fetch(LATEST_RELEASE_API, {
		signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
		headers: { accept: "application/vnd.github+json" },
	});
	if (!response.ok) throw new Error(`GitHub answered ${response.status} for Lightpanda's latest release`);
	const payload: unknown = await response.json();
	const tag = isRecord(payload) ? payload["tag_name"] : undefined;
	if (typeof tag !== "string" || !TAG_PATTERN.test(tag)) {
		throw new Error("Lightpanda's latest release has no usable tag");
	}
	const assets = isRecord(payload) && Array.isArray(payload["assets"]) ? payload["assets"] : [];
	const entry = assets.find((item): item is Record<string, unknown> => isRecord(item) && item["name"] === asset);
	const url = entry?.["browser_download_url"];
	if (typeof url !== "string" || !url.startsWith(RELEASE_DOWNLOADS)) {
		throw new Error(`Lightpanda ${tag} has no ${asset}`);
	}
	const rawDigest = entry?.["digest"];
	const digest = typeof rawDigest === "string" ? DIGEST_PATTERN.exec(rawDigest)?.[1]?.toLowerCase() : undefined;
	if (!digest) throw new Error(`GitHub lists no SHA-256 digest for ${asset} of Lightpanda ${tag}`);
	return { tag, url, digest };
}

/** Downloads and verifies a release, then renames it over the binary, which running sessions keep using. */
async function install(binary: string, release: Release, deps: BrowserDeps): Promise<void> {
	const response = await deps.fetch(release.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
	if (!response.ok) throw new Error(`GET ${release.url} answered ${response.status}`);
	const bytes = Buffer.from(await response.arrayBuffer());
	if (createHash("sha256").update(bytes).digest("hex") !== release.digest) {
		throw new Error(`${release.url} does not match its SHA-256 digest`);
	}
	const store = dirname(binary);
	await mkdir(store, { recursive: true });
	const temporary = join(store, `.install-${randomBytes(6).toString("hex")}`);
	try {
		await writeFile(temporary, bytes);
		await chmod(temporary, 0o755);
		await rename(temporary, binary);
	} finally {
		await rm(temporary, { force: true });
	}
	await writeAtomically(join(store, "version"), `${release.tag}\n`);
}

async function checkDue(store: string, now: number): Promise<boolean> {
	const age = now / 1000 - Number(await readText(join(store, "checked-at")));
	return !(age >= 0 && age < CHECK_INTERVAL_SECONDS);
}

/** Removes downloads that a run which died left behind. */
async function sweep(store: string, now: number): Promise<void> {
	for (const name of await readdir(store).catch((): string[] => [])) {
		if (!name.startsWith(".install-")) continue;
		const path = join(store, name);
		const modified = await stat(path).then(
			(info) => info.mtimeMs,
			() => now,
		);
		if (now - modified > STALE_WORK_MS) await rm(path, { recursive: true, force: true }).catch(() => undefined);
	}
}

async function writeAtomically(path: string, text: string): Promise<void> {
	const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		await writeFile(temporary, text);
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}

async function readTag(path: string): Promise<string | undefined> {
	const text = (await readText(path))?.trim();
	return text && TAG_PATTERN.test(text) ? text : undefined;
}

function readText(path: string): Promise<string | undefined> {
	return readFile(path, "utf8").catch(() => undefined);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
