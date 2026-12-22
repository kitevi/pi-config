import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, lstat, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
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
		// Where a test puts a stand-in for a command.
		PATH: [join(home, "bin"), process.env["PATH"]].join(delimiter),
	};
}

async function runBootstrap(home: string, script = bootstrapPath): Promise<string> {
	const { stdout } = await execFileAsync(process.execPath, [script], {
		cwd: repoRoot,
		env: bootstrapEnv(home),
		timeout: 30_000,
	});
	return stdout;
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

			assert.match(await runBootstrap(home), /^removed stale link .*removed-extension\.ts$/m);

			await assert.rejects(lstat(staleLink), { code: "ENOENT" });
			assert.equal(await readFile(runtimeConfig, "utf8"), '{"lastUsed":{}}\n');
			assert.equal((await lstat(join(extensionsDir, "meter.ts"))).isSymbolicLink(), true);
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});
});

void describe("bootstrap removal of what the repository dropped", () => {
	/** Installs settings that list `packages`, and a `pi` that records how it is called and then fails for npm packages. */
	async function installPackages(home: string, packages: unknown[]): Promise<() => Promise<string[]>> {
		const agentDir = join(home, ".pi", "agent");
		await mkdir(agentDir, { recursive: true });
		await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages }));
		const pi = '#!/bin/sh\necho "$PI_CODING_AGENT_DIR $*" >> "$HOME/calls"\ncase "$2" in npm:*) exit 1 ;; esac\n';
		await mkdir(join(home, "bin"));
		await writeFile(join(home, "bin", "pi"), pi, { mode: 0o755 });
		await writeFile(join(home, "calls"), "");
		return async () => (await readFile(join(home, "calls"), "utf8")).split("\n").filter(Boolean);
	}

	void it("removes the paths the last run recorded, and nothing else", async () => {
		const home = await mkdtemp(join(tmpdir(), "pi-config-dropped-"));
		const agentDir = join(home, ".pi", "agent");
		const record = join(agentDir, ".pi-config-installed.json");

		try {
			await runBootstrap(home);
			const declared = JSON.parse(await readFile(record, "utf8")) as string[];
			assert.deepEqual([...declared].sort(), ["APPEND_SYSTEM.md", "keybindings.json", "mcp.json", "models.json", "settings.json", "skills"]);

			// As an older version that installed more would have left it. The user has since made `themes` their own.
			await writeFile(record, JSON.stringify([...declared, "prompts", "package-config.json", "themes", "already-gone.json"]));
			await symlink(join(repoRoot, "prompts"), join(agentDir, "prompts"));
			await mkdir(join(agentDir, "themes"));
			for (const name of ["package-config.json", "auth.json"]) await writeFile(join(agentDir, name), "{}\n");
			const output = await runBootstrap(home);

			assert.deepEqual(output.split("\n").filter((line) => line.startsWith("removed ")), [
				`removed ${join(agentDir, "prompts")}`,
				`removed ${join(agentDir, "package-config.json")}`,
			]);
			const left = await readdir(agentDir);
			assert.deepEqual(left.filter((name) => ["prompts", "package-config.json", "themes", "auth.json"].includes(name)).sort(), ["auth.json", "themes"]);
			assert.deepEqual(JSON.parse(await readFile(record, "utf8")), declared);
			assert.doesNotMatch(await runBootstrap(home), /^removed /m);
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});

	void it("never follows the record out of the pi directory", async () => {
		const home = await mkdtemp(join(tmpdir(), "pi-config-record-"));
		const agentDir = join(home, ".pi", "agent");

		try {
			await mkdir(agentDir, { recursive: true });
			await writeFile(join(home, "notes.txt"), "keep");
			await writeFile(join(agentDir, ".pi-config-installed.json"), JSON.stringify(["../../notes.txt"]));
			await assert.rejects(runBootstrap(home), /Refusing unsafe path/);
			assert.equal(await readFile(join(home, "notes.txt"), "utf8"), "keep");
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});

	void it("uninstalls only the packages settings.json dropped, and finishes when that fails", async () => {
		const home = await mkdtemp(join(tmpdir(), "pi-config-packages-"));
		const agentDir = join(home, ".pi", "agent");
		const settings = JSON.parse(await readFile(join(repoRoot, "settings.json"), "utf8")) as { packages: unknown[] };

		try {
			const git = "https://example.invalid/dropped";
			const calls = await installPackages(home, ["npm:dropped", { source: git, skills: [] }, ...settings.packages]);
			const output = await runBootstrap(home);

			assert.deepEqual(await calls(), [`${agentDir} remove npm:dropped`, `${agentDir} remove ${git}`]);
			assert.match(output, /^could not remove package npm:dropped: /m);
			assert.match(output, /^removed package https:\/\/example\.invalid\/dropped$/m);
			assert.deepEqual(JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")), settings);
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});

	void it("uninstalls nothing when the repository has lost settings.json", async () => {
		const home = await mkdtemp(join(tmpdir(), "pi-config-lost-"));
		const checkout = join(home, "checkout");

		try {
			await mkdir(checkout);
			for (const name of ["bootstrap.mjs", "APPEND_SYSTEM.md"]) await copyFile(join(repoRoot, name), join(checkout, name));
			const calls = await installPackages(home, ["npm:kept"]);
			await runBootstrap(home, join(checkout, "bootstrap.mjs"));

			assert.deepEqual(await calls(), []);
			assert.equal(await readFile(join(home, ".pi", "agent", "settings.json.bak"), "utf8"), '{"packages":["npm:kept"]}');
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
			const deepseek = models.find((model) => model.id === "deepseek-v4.1-flash-1214");

			assert.equal(deepseek?.contextWindow, 232000);
			assert.equal(deepseek?.maxTokens, 32000);

			// Only DeepSeek V4.1 Flash 1214 stays; the 1017, eco, and every other gateway model stay out.
			assert.deepEqual(models.map((model) => model.id), ["deepseek-v4.1-flash-1214"]);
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
			const deepseek = provider?.models?.find((model) => model.id === "deepseek-ai/deepseek-v4.1-flash-1214");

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
			const deepseek = provider?.models?.find((model) => model.id === "deeprelay/deepseek-v4.1-flash-1214");

			assert.deepEqual(provider?.models?.map((model) => model.id), ["deeprelay/deepseek-v4.1-flash-1214"]);
			assert.equal(deepseek?.contextWindow, 1048576);
			assert.equal(deepseek?.maxTokens, 393216);
			assert.equal(deepseek?.thinkingLevelMap?.off, "none");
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
