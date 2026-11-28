/**
 * Keeps Lightpanda (https://lightpanda.io) installed and current for pi's
 * browser. mcp.json declares the browser as the MCP server "browser", which runs
 * `~/.cache/pi-lightpanda/lightpanda mcp`; Lightpanda maintains the browser, the
 * server, and the tool descriptions the model reads. Spec: docs/browser.md.
 *
 * When a session starts, the extension looks for Lightpanda's latest release at
 * most once a day, in the background. It downloads the build for the platform,
 * checks it against the SHA-256 digest GitHub lists for it, and renames it over
 * the binary. Sessions already running keep the binary they started, so a new
 * release takes effect in the next session. Reconciliation stays offline.
 *
 * pi starts mcp.json servers when a session starts, before a first download can
 * finish, so the session that installs Lightpanda gets the browser only after
 * /mcp reconnect browser; every later session has it from the start.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const LATEST_RELEASE_API = "https://api.github.com/repos/lightpanda-io/browser/releases/latest";
const RELEASE_DOWNLOADS = "https://github.com/lightpanda-io/browser/releases/download/";
/** Release tags such as `1.0.6` and `1.0.6-rc1`. */
const TAG_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;
const CHECK_INTERVAL_SECONDS = 24 * 60 * 60;
const CHECK_TIMEOUT_MS = 15_000;
/** A build is about 90 MB. */
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
/** A download this old belongs to a run that died; it is swept. */
const STALE_WORK_MS = 60 * 60 * 1000;

/** The binary mcp.json runs. A fixed path: mcp.json's `command` expands `~/` but no variables. */
export function binaryPath(home: string): string {
	return join(home, ".cache", "pi-lightpanda", "lightpanda");
}

/** The release asset for a Node `process.platform` and `process.arch`. */
export function assetName(platform: string, arch: string): string | undefined {
	const cpu = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : undefined;
	const os = platform === "darwin" ? "macos" : platform === "linux" ? "linux" : undefined;
	return cpu && os ? `lightpanda-${cpu}-${os}` : undefined;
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

export default function browser(pi: ExtensionAPI): void {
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
	let pending: Promise<void> | undefined;
	pi.on("session_start", (_event, ctx) => {
		const notify: Notify = (message, type) => ctx.ui.notify(message, type);
		if (!asset) {
			notify(`pi's browser is unavailable: Lightpanda publishes no build for ${deps.platform} on ${deps.arch}.`, "warning");
			return;
		}
		// Not awaited: a download must not hold up the session.
		pending ??= update(binary, asset, deps, notify).finally(() => {
			pending = undefined;
		});
	});
	return {
		settled: async () => {
			await pending;
		},
	};
}

interface Release {
	tag: string;
	url: string;
	/** Lowercase hex SHA-256 of the asset. */
	digest: string;
}

/** Installs Lightpanda, or its newer release, after checking GitHub at most once a day. */
async function update(binary: string, asset: string, deps: BrowserDeps, notify: Notify): Promise<void> {
	const store = dirname(binary);
	const installed = await exists(binary);
	if (installed && !(await checkDue(store, deps.now()))) return;
	try {
		const release = await latestRelease(deps, asset);
		if (!installed || release.tag !== (await readTag(join(store, "version")))) {
			if (!installed) notify(`Installing Lightpanda ${release.tag} for pi's browser...`, "info");
			await install(binary, release, deps);
			notify(
				installed
					? `Lightpanda ${release.tag} is installed; pi's browser uses it from the next session.`
					: `Lightpanda ${release.tag} is installed. pi's browser starts with the next session, or now with /mcp reconnect browser.`,
				"info",
			);
		}
	} catch (error) {
		if (!installed) {
			notify(`pi's browser is unavailable: Lightpanda could not be installed (${errorMessage(error)}). The next session tries again.`, "warning");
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
	const release = (await response.json()) as { tag_name?: unknown; assets?: unknown } | null;
	const tag = release?.tag_name;
	if (typeof tag !== "string" || !TAG_PATTERN.test(tag)) throw new Error("Lightpanda's latest release has no usable tag");
	const assets: unknown[] = Array.isArray(release?.assets) ? release.assets : [];
	const entry = assets.find((item) => (item as { name?: unknown } | null)?.name === asset) as
		| { browser_download_url?: unknown; digest?: unknown }
		| undefined;
	const url = entry?.browser_download_url;
	if (typeof url !== "string" || !url.startsWith(RELEASE_DOWNLOADS)) throw new Error(`Lightpanda ${tag} has no ${asset}`);
	const digest = typeof entry?.digest === "string" ? /^sha256:([0-9a-f]{64})$/i.exec(entry.digest)?.[1] : undefined;
	if (!digest) throw new Error(`GitHub lists no SHA-256 digest for ${asset} of Lightpanda ${tag}`);
	return { tag, url, digest: digest.toLowerCase() };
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
	const temporary = `${path}.${process.pid}.tmp`;
	await writeFile(temporary, text);
	await rename(temporary, path);
}

async function readTag(path: string): Promise<string | undefined> {
	const text = (await readText(path))?.trim();
	return text && TAG_PATTERN.test(text) ? text : undefined;
}

function readText(path: string): Promise<string | undefined> {
	return readFile(path, "utf8").catch(() => undefined);
}

function exists(path: string): Promise<boolean> {
	return stat(path).then(
		() => true,
		() => false,
	);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
