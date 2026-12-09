import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, lstat, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { describe, it } from "vitest";

const execFileAsync = promisify(execFile);
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const bootstrapPath = join(repoRoot, "bootstrap.mjs");

function bootstrapEnv(home: string): NodeJS.ProcessEnv {
	return {
		...process.env,
		HOME: home,
		USERPROFILE: home,
	};
}

async function runBootstrap(home: string): Promise<void> {
	await execFileAsync(process.execPath, [bootstrapPath], {
		cwd: repoRoot,
		env: bootstrapEnv(home),
		timeout: 30_000,
	});
}

function appendSystemPath(home: string): string {
	return join(home, ".pi", "agent", "APPEND_SYSTEM.md");
}

void describe("bootstrap reconciliation", () => {
	void it("installs APPEND_SYSTEM.md as a regular file matching the repository copy", async () => {
		const home = await mkdtemp(join(tmpdir(), "pi-config-bootstrap-"));

		try {
			await runBootstrap(home);

			const repoAppend = await readFile(join(repoRoot, "APPEND_SYSTEM.md"), "utf8");
			const generatedPath = appendSystemPath(home);
			const firstOutput = await readFile(generatedPath, "utf8");
			const targetStat = await lstat(generatedPath);

			assert.equal(firstOutput, repoAppend);
			assert.equal(targetStat.isFile(), true);
			assert.equal(targetStat.isSymbolicLink(), false);

			await runBootstrap(home);
			assert.equal(await readFile(generatedPath, "utf8"), firstOutput);
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});
});

void describe("bootstrap extension links", () => {
	void it("prunes repo-owned links that lost their source and keeps undeclared runtime files", async () => {
		const home = await mkdtemp(join(tmpdir(), "pi-config-extensions-"));
		const extensionsDir = join(home, ".pi", "agent", "extensions");
		const staleLink = join(extensionsDir, "removed-extension.ts");
		const runtimeConfig = join(extensionsDir, "pi-model-sort.json");

		try {
			await mkdir(extensionsDir, { recursive: true });
			await symlink(join(repoRoot, "extensions", "removed-extension.ts"), staleLink);
			await writeFile(runtimeConfig, '{"lastUsed":{}}\n');

			await runBootstrap(home);

			await assert.rejects(lstat(staleLink), { code: "ENOENT" });
			assert.equal(await readFile(runtimeConfig, "utf8"), '{"lastUsed":{}}\n');
			assert.equal((await lstat(join(extensionsDir, "git-editor-guard.ts"))).isSymbolicLink(), true);
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});
});

void describe("bootstrap Pi settings", () => {
	void it("preserves the installation identity and changelog markers but replaces preferences", async () => {
		const home = await mkdtemp(join(tmpdir(), "pi-config-settings-"));
		const agentDir = join(home, ".pi", "agent");
		const settingsPath = join(agentDir, "settings.json");
		const packageKey = JSON.stringify({ source: "npm:example-package", scope: "user" });

		try {
			const settings = SettingsManager.create(repoRoot, agentDir);
			const deviceId = settings.getOrCreateDeviceId();
			settings.setLastChangelogVersion("1.6.0");
			settings.setExtensionChangelogVersion(packageKey, "0.2.0");
			settings.setTheme("stale-theme");
			settings.setDefaultModelAndProvider("stale-provider", "stale-model");
			await settings.flush();

			await runBootstrap(home);
			const firstOutput = await readFile(settingsPath, "utf8");
			const repoSettings = JSON.parse(await readFile(join(repoRoot, "settings.json"), "utf8"));
			assert.deepEqual(JSON.parse(firstOutput), {
				...repoSettings,
				deviceId,
				lastChangelogVersion: "1.6.0",
				extensionChangelogVersions: { [packageKey]: "0.2.0" },
			});
			const reloaded = SettingsManager.create(repoRoot, agentDir);
			assert.equal(reloaded.getOrCreateDeviceId(), deviceId);
			assert.equal(reloaded.getLastChangelogVersion(), "1.6.0");
			assert.equal(reloaded.getExtensionChangelogVersion(packageKey), "0.2.0");

			await runBootstrap(home);
			assert.equal(await readFile(settingsPath, "utf8"), firstOutput);
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});

	void it.each([
		"not valid JSON",
		'{"deviceId":123}',
		'{"lastChangelogVersion":7}',
		'{"extensionChangelogVersions":{"npm:example-package":2}}',
		'{"extensionChangelogVersions":["0.2.0"]}',
	])("replaces invalid existing settings: %s", async (existing) => {
		const home = await mkdtemp(join(tmpdir(), "pi-config-invalid-settings-"));
		const settingsPath = join(home, ".pi", "agent", "settings.json");

		try {
			await mkdir(dirname(settingsPath), { recursive: true });
			await writeFile(settingsPath, existing);
			await runBootstrap(home);
			assert.deepEqual(
				JSON.parse(await readFile(settingsPath, "utf8")),
				JSON.parse(await readFile(join(repoRoot, "settings.json"), "utf8")),
			);
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});
});

void describe("bootstrap MCP config", () => {
	void it("installs native mcp.json and leaves an undeclared mcporter file", async () => {
		const home = await mkdtemp(join(tmpdir(), "pi-config-mcp-"));
		const agentDir = join(home, ".pi", "agent");
		const mcporterPath = join(home, ".mcporter", "mcporter.json");

		try {
			await mkdir(dirname(mcporterPath), { recursive: true });
			await writeFile(mcporterPath, "{\"kept\":true}\n");

			await runBootstrap(home);

			const installed = JSON.parse(await readFile(join(agentDir, "mcp.json"), "utf8")) as {
				mcpServers?: { context7?: { url?: string } };
			};
			assert.equal(installed.mcpServers?.context7?.url, "https://mcp.context7.com/mcp");
			assert.equal(await readFile(mcporterPath, "utf8"), "{\"kept\":true}\n");
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});
});

void describe("bootstrap pi-vcc settings", () => {
	void it("lets pi-vcc own compaction", async () => {
		const home = await mkdtemp(join(tmpdir(), "pi-config-vcc-"));

		try {
			await runBootstrap(home);

			const agentDir = join(home, ".pi", "agent");
			const configPath = join(agentDir, "pi-vcc-config.json");
			const parsed = JSON.parse(await readFile(configPath, "utf8")) as {
				overrideDefaultCompaction?: boolean;
			};
			const repoCopy = JSON.parse(await readFile(join(repoRoot, "pi-vcc-config.json"), "utf8")) as unknown;

			assert.deepEqual(parsed, repoCopy);
			assert.equal(parsed.overrideDefaultCompaction, true);
			await assert.rejects(lstat(join(agentDir, "compaction.json")), { code: "ENOENT" });
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});
});

void describe("bootstrap model config", () => {
	void it("installs models.json declaring the opendesign provider", async () => {
		const home = await mkdtemp(join(tmpdir(), "pi-config-models-"));

		try {
			await runBootstrap(home);

			const installed = JSON.parse(await readFile(join(home, ".pi", "agent", "models.json"), "utf8")) as {
				providers?: Record<
					string,
					{
						baseUrl?: string;
						api?: string;
						apiKey?: string;
						models?: {
							id?: string;
							api?: string;
							baseUrl?: string;
							contextWindow?: number;
							maxTokens?: number;
							compat?: { forceAdaptiveThinking?: boolean };
						}[];
					}
				>;
			};
			const provider = installed.providers?.["opendesign"];

			assert.equal(provider?.baseUrl, "https://amr-link.open-design.ai/v1");
			assert.equal(provider?.api, "openai-completions");
			assert.match(provider?.apiKey ?? "", /^\$\{OPENDESIGN_API_KEY\}$/);
			const models = provider?.models ?? [];
			const deepseek = models.find((model) => model.id === "deepseek-v4.1-flash");

			assert.equal(deepseek?.contextWindow, 328000);
			assert.equal(deepseek?.maxTokens, 128000);

			const haiku = models.find((model) => model.id === "claude-haiku-5.5");

			assert.equal(haiku?.contextWindow, 228000);
			assert.equal(haiku?.maxTokens, 128000);
			// Chat Completions caches Claude prefixes erratically; the Anthropic route caches the whole prefix.
			assert.equal(haiku?.api, "anthropic-messages");
			assert.equal(haiku?.baseUrl, "https://amr-link.open-design.ai");
			assert.equal(haiku?.compat?.forceAdaptiveThinking, true);

			const minimax = models.find((model) => model.id === "minimax-m4");

			assert.equal(minimax?.contextWindow, 232000);
			assert.equal(minimax?.maxTokens, 32000);
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});

	void it("installs models.json declaring the deploy provider", async () => {
		const home = await mkdtemp(join(tmpdir(), "pi-config-models-"));

		try {
			await runBootstrap(home);

			const installed = JSON.parse(await readFile(join(home, ".pi", "agent", "models.json"), "utf8")) as {
				providers?: Record<
					string,
					{
						baseUrl?: string;
						api?: string;
						apiKey?: string;
						models?: {
							id?: string;
							contextWindow?: number;
							maxTokens?: number;
							compat?: { supportsDeveloperRole?: boolean };
						}[];
					}
				>;
			};
			const provider = installed.providers?.["deploy"];

			assert.equal(provider?.baseUrl, "https://api-cdn.deploy.com/api/v1");
			assert.equal(provider?.api, "openai-completions");
			assert.match(provider?.apiKey ?? "", /^\$\{DEPLOY_API_KEY\}$/);
			const deepseek = provider?.models?.find((model) => model.id === "deepseek-ai/deepseek-v4.1-flash-1017");

			assert.equal(deepseek?.contextWindow, 1048576);
			assert.equal(deepseek?.maxTokens, 384000);
			assert.equal(deepseek?.compat?.supportsDeveloperRole, false);
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});

	void it("installs models.json declaring the deeprelay provider", async () => {
		const home = await mkdtemp(join(tmpdir(), "pi-config-models-"));

		try {
			await runBootstrap(home);

			const installed = JSON.parse(await readFile(join(home, ".pi", "agent", "models.json"), "utf8")) as {
				providers?: Record<
					string,
					{
						baseUrl?: string;
						api?: string;
						apiKey?: string;
						models?: {
							id?: string;
							contextWindow?: number;
							maxTokens?: number;
							thinkingLevelMap?: { off?: string | null };
						}[];
					}
				>;
			};
			const provider = installed.providers?.["deeprelay"];

			assert.equal(provider?.baseUrl, "https://api.deeprelay.ai/v1");
			assert.equal(provider?.api, "openai-completions");
			assert.match(provider?.apiKey ?? "", /^\$\{DEEPRELAY_API_KEY\}$/);
			const glm = provider?.models?.find((model) => model.id === "deeprelay/glm-5.4");

			assert.equal(glm?.contextWindow, 1048576);
			assert.equal(glm?.maxTokens, 131072);
			assert.equal(glm?.thinkingLevelMap?.off, null);
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});
});

void describe("bootstrap managed writes", () => {
	void it("writes the declared settings and leaves no temporary siblings", async () => {
		const home = await mkdtemp(join(tmpdir(), "pi-config-atomic-"));

		try {
			await runBootstrap(home);

			const agentDir = join(home, ".pi", "agent");
			const repo = JSON.parse(await readFile(join(repoRoot, "settings.json"), "utf8"));
			const installed = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));

			assert.deepEqual(installed, repo);
			assert.deepEqual((await readdir(agentDir)).filter((name) => name.endsWith(".tmp")), []);
			assert.deepEqual((await readdir(join(agentDir, "extensions"))).filter((name) => name.endsWith(".tmp")), []);
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});
});
