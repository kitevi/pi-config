import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentSession, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

void describe("buku", () => {
	let dir = "";

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "pi-config-buku-"));
		// The agent directory as reconciliation leaves it, with this extension alone.
		await mkdir(join(dir, "extensions"));
		await symlink(join(repoRoot, "extensions", "buku.ts"), join(dir, "extensions", "buku.ts"));
		await symlink(join(repoRoot, "skills"), join(dir, "skills"));
		vi.stubEnv("PI_CODING_AGENT_DIR", dir);
		// A PATH without Buku, whether or not this machine has it.
		await mkdir(join(dir, "bin"));
		await symlink("/bin/sh", join(dir, "bin", "sh"));
		vi.stubEnv("PATH", join(dir, "bin"));
	});
	afterEach(async () => {
		vi.unstubAllEnvs();
		await rm(dir, { recursive: true, force: true });
	});

	void it("loads the skill only while Buku is on PATH, and follows a change on reload", async () => {
		const all = (await readdir(join(repoRoot, "skills"))).sort();
		const withoutBuku = all.filter((name) => name !== "buku");
		const settings = JSON.parse(await readFile(join(repoRoot, "settings.json"), "utf8"));
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			settingsManager: SettingsManager.inMemory({ ...settings, packages: [] }),
			sessionManager: SessionManager.inMemory(dir),
		});
		const loaded = () => session.resourceLoader.getSkills().skills.map((skill) => skill.name).sort();

		try {
			await session.bindExtensions({});
			expect(loaded()).toEqual(withoutBuku);

			await writeFile(join(dir, "bin", "buku"), "#!/bin/sh\n", { mode: 0o755 });
			await session.reload();
			expect(loaded()).toEqual(all);

			await rm(join(dir, "bin", "buku"));
			await session.reload();
			expect(loaded()).toEqual(withoutBuku);
		} finally {
			session.dispose();
		}
	});
});
