import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Use the same bundled class/extension-loader identity as the shipped CLI.
// Importing the SDK does not launch pi or start terminal I/O.
const sdkUrl = new URL("./bundle/index.js", import.meta.resolve("@earendil-works/pi-coding-agent"));
const { createAgentSession, DefaultResourceLoader, InteractiveMode, FooterComponent, SettingsManager, SessionManager, initTheme } = await import(sdkUrl.href);
const temp = mkdtempSync(join(tmpdir(), "footer-veil-ui-"));
const cwd = join(temp, "project");
const agentDir = join(temp, "agent");
mkdirSync(cwd);
mkdirSync(agentDir);
process.env.PI_CODING_AGENT_DIR = agentDir;
writeFileSync(join(agentDir, "keybindings.json"), JSON.stringify({
	"app.model.cycleForward": [], "app.session.togglePath": [], "app.models.toggleProvider": [],
}));
globalThis.fetch = async () => { throw new Error("Network prohibited in footer veil regression"); };
const statuses = join(temp, "statuses.ts");
writeFileSync(statuses, `export default function(pi) {
	pi.on("session_start", (_event, ctx) => {
		ctx.ui.setStatus("sample-provider", "SAMPLE_STATUS");
		ctx.ui.setStatus("unrelated", "OTHER_STATUS");
	});
}`);
const veilPath = fileURLToPath(new URL("../../extensions/footer-veil.ts", import.meta.url));
const originalRender = FooterComponent.prototype.render;
const model = {
	id: "MODEL_PRIVATE_" + "long-name-".repeat(8), name: "Fixture model", provider: "fixture-provider",
	api: "openai-completions", baseUrl: "https://fixture.invalid", reasoning: true, input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000_000, maxTokens: 1000,
};
const settingsManager = SettingsManager.inMemory({ packages: [], theme: "dark", compaction: { enabled: false } });
const resourceLoader = new DefaultResourceLoader({
	cwd, agentDir, settingsManager, additionalExtensionPaths: [veilPath, statuses],
	noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
});
const errors = [];
const notices = [];
let session, mode;
try {
	await resourceLoader.reload();
	const created = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, model, sessionManager: SessionManager.inMemory(cwd), noTools: "all" });
	assert.deepEqual(created.extensionsResult.errors, []);
	session = created.session;
	initTheme("dark");
	mode = new InteractiveMode({ session, setBeforeSessionInvalidate() {}, setRebindSession() {} });
	// Suppress terminal scheduling only; retain the real footer and its rendering.
	mode.renderer.requestRender = () => {};
	mode.showExtensionNotify = (message) => notices.push(message);
	mode.showError = (message) => errors.push(message);
	await session.bindExtensions({ uiContext: mode.createExtensionUIContext(), mode: "tui", onError: e => errors.push(e.message) });
	mode.setupExtensionShortcuts(session.extensionRunner);
	const assertVisibility = (shown, stage) => {
		for (const width of [35, 60, 140]) {
			const [directory, stats, ...rest] = mode.footer.render(width);
			assert.ok(directory.length > 0, `${stage}: directory line at width ${width}`);
			assert.ok(stats.includes("/1.0M"), `${stage}: context stats retained at width ${width}`);
			assert.equal(stats.includes("MODEL_PRIVATE"), shown, `${stage}: model visibility at width ${width}`);
			for (const status of ["SAMPLE_STATUS", "OTHER_STATUS"]) {
				assert.equal(rest.join("\n").includes(status), shown, `${stage}: ${status} at width ${width}`);
			}
		}
	};
	const press = async (key = "\x10") => {
		mode.defaultEditor.handleInput(key);
		await new Promise(resolve => setImmediate(resolve));
	};
	assertVisibility(false, "startup");
	await press(); assertVisibility(true, "Ctrl+P");
	await press(); assertVisibility(false, "second Ctrl+P");
	await press("\x1b[112;5u"); assertVisibility(true, "Kitty Ctrl+P");
	assert.deepEqual(notices, ["shown", "hidden", "shown"].map((state) => `Model info and usage ${state}.`));
	mode.resetExtensionUI();
	await session.reload(); // real shutdown, module reload, session_start, resources_discover
	mode.setupExtensionShortcuts(session.extensionRunner);
	assertVisibility(false, "reload");
	await press(); assertVisibility(true, "Ctrl+P after reload");
	await session.extensionRunner.emit({ type: "session_shutdown", reason: "exit" });
	assert.equal(FooterComponent.prototype.render, originalRender);
	assert.deepEqual(errors, []);
	console.log("PASS");
} finally {
	mode?.footerDataProvider.dispose();
	session?.dispose();
	rmSync(temp, { recursive: true, force: true });
}
