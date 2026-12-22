/**
 * Loads the `buku` skill only on a machine that has Buku, so without it pi offers no `/skill:buku` and `/guide` does
 * not list it.
 *
 * An extension can add a skill but not remove one, so `settings.json` keeps pi from loading `skills/buku` by itself
 * (`-skills/buku`). pi asks for the skill at every session start and `/reload`, so installing or removing Buku needs no
 * setup run.
 */
import { join } from "node:path";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";

export default function buku(pi: ExtensionAPI): void {
	pi.on("resources_discover", async () => {
		// The check the skill's wrapper, `scripts/bk`, makes before every command.
		const { code } = await pi.exec("sh", ["-c", "command -v buku"]);
		return code === 0 ? { skillPaths: [join(getAgentDir(), "skills", "buku")] } : {};
	});
}
