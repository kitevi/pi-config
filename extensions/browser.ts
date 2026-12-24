/**
 * Registers `browser`: runs a Playwright script in headless Chromium and returns what it prints. Each call has its own
 * process and browser, and both end with the script; `lib/browser-runner.cjs` says why nothing is left behind.
 * pi installs and updates Playwright as a package (`settings.json`). Spec: docs/browser.md.
 */
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// Reconciliation installs this file as a symlink into the checkout.
const RUNNER = join(dirname(dirname(realpathSync(fileURLToPath(import.meta.url)))), "lib", "browser-runner.cjs");
const DEFAULT_TIMEOUT_SECONDS = 60;
const MAX_TIMEOUT_SECONDS = 600;

const DESCRIPTION =
	"Runs a Playwright script in headless Chromium and returns what it prints. The script is the body of an async function in which `page`, `context`, `browser`, `devices`, and `require` are ready, so it can start with `await page.goto(...)`; print with `console.log`. " +
	"Each call starts a fresh browser that closes when the script ends, so do a whole flow in one script. " +
	"When the script fails, the answer shows the page's URL and accessibility tree. " +
	"A screenshot shows the page as a user sees it: `await page.screenshot({ path: \"/tmp/shot.png\" })` in the script, then `image(await tools.read({ path: \"/tmp/shot.png\" }))`.";

export default function browser(pi: ExtensionAPI): void {
	register(pi, getAgentDir(), join(homedir(), ".cache", "pi-playwright"));
}

/** `store` holds Chromium, apart from the browsers of the user's own Playwright projects. */
export function register(pi: ExtensionAPI, agentDir: string, store: string): void {
	const playwright = join(agentDir, "npm", "node_modules", "playwright-core");
	const env = { ...process.env, PLAYWRIGHT_BROWSERS_PATH: store };

	pi.registerTool({
		name: "browser",
		label: "Browser",
		description: DESCRIPTION,
		parameters: Type.Object({
			script: Type.String({ description: "Playwright code: the body of an async function" }),
			timeout: Type.Optional(
				Type.Number({ description: `Seconds the script may take; default ${DEFAULT_TIMEOUT_SECONDS}, at most ${MAX_TIMEOUT_SECONDS}` }),
			),
		}),
		async execute(_toolCallId, { script, timeout = DEFAULT_TIMEOUT_SECONDS }, signal, _onUpdate, ctx) {
			const timeoutMs = Math.min(timeout, MAX_TIMEOUT_SECONDS) * 1000;
			const options = { cwd: ctx.cwd, env, signal, maxBuffer: 10 * 1024 * 1024, windowsHide: true };
			const running = promisify(execFile)("node", [RUNNER, playwright], options);
			const { child } = running;
			child.stdin?.on("error", () => undefined);
			// Left open on purpose: its end tells the runner that pi is gone.
			child.stdin?.write(`${JSON.stringify({ script, timeoutMs })}\n`);
			try {
				const { stdout, stderr } = await running;
				return { content: [{ type: "text", text: `${stdout}${stderr}`.trim() || "The script printed nothing." }], details: undefined };
			} catch (error) {
				const { stdout = "", stderr = "", code, signal: killedBy, message } = error as Error & Partial<Record<"stdout" | "stderr" | "code" | "signal", unknown>>;
				// With code 1, the runner has already said what went wrong.
				const reason = code === 1 ? "" : killedBy === "SIGKILL" ? "The script no longer answered, so it was stopped." : message;
				throw new Error(`${stdout}${stderr}\n${reason}`.trim());
			} finally {
				// Esc ends a script politely; one that is stuck in an endless loop needs more.
				setTimeout(() => child.kill("SIGKILL"), 2_000).unref();
			}
		},
	});
}
