/**
 * HBM companion
 *
 * Projects that map Hibernate entities with `.hbm.xml` files keep table and
 * column names, relationships, fetching, cascades, filters, and ordering out of
 * the Java class, so a model that reads only the class misjudges how the entity
 * persists. After a turn whose `read`, `grep`, or `bash` call named an entity's
 * file under `src/main/java`, this adds one message naming the companion
 * mapping under `src/main/resources`, once per mapping on the session branch.
 *
 * The message is a `turn_end` entry: it follows the turn's tool results, and
 * one message covers every entity the turn showed. The `system-reminder` tag
 * marks it as coming from pi, since a custom message reaches the model with
 * the user role. See docs/hbm-companion.md.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type {
	CustomMessageEntryDraft,
	ExtensionAPI,
	ExtensionContext,
	ToolResultEvent,
} from "@earendil-works/pi-coding-agent";

const CUSTOM_TYPE = "hbm-companion";
const JAVA_SOURCES = `${path.sep}src${path.sep}main${path.sep}java${path.sep}`;
// `=`, `:` and `,` end a word, so `--file=Foo.java` and `HEAD:src/main/java/Foo.java` yield the path.
const JAVA_WORD = /[^\s'"`;|&<>()=:,]+\.java(?![\w$.])/g;

export default function hbmCompanion(pi: ExtensionAPI): void {
	const shown = new Set<string>();

	pi.on("tool_result", (event, ctx) => {
		for (const file of javaFilesNamed(event)) {
			const mapping = companionMapping(path.resolve(ctx.cwd, file));
			if (mapping !== undefined) shown.add(mapping);
		}
	});

	pi.on("turn_end", (event, ctx) => {
		const candidates = [...shown];
		shown.clear();
		// An aborted or failed turn ends the run, so its mappings wait until the model shows the entity again.
		if (candidates.length === 0 || event.outcome !== "completed") return undefined;
		const reminded = remindedMappings(ctx);
		const mappings = candidates.filter((mapping) => !reminded.has(mapping));
		if (mappings.length === 0) return undefined;
		return { entries: [...event.entries, reminderEntry(mappings, ctx.cwd)] };
	});
}

/** Java files a successful `read` or `grep` targets, or any `bash` command names. */
function javaFilesNamed(event: ToolResultEvent): string[] {
	// Only a `grep` inside one class counts: results across directories touch many entities.
	if (event.toolName === "read" || event.toolName === "grep") {
		const file = event.input["path"];
		return !event.isError && typeof file === "string" && file.endsWith(".java") ? [file] : [];
	}
	if (event.toolName !== "bash") return [];
	// A pipeline can print the file and still exit non-zero, so a failed command counts.
	const command = event.input["command"];
	if (typeof command !== "string") return [];
	return command.match(JAVA_WORD) ?? [];
}

/** `Name.hbm.xml` in the class's package directory under `src/main/resources`, or in the nearest parent package that has it. */
function companionMapping(javaFile: string): string | undefined {
	const sources = javaFile.lastIndexOf(JAVA_SOURCES);
	if (sources === -1) return undefined;
	const resources = path.join(javaFile.slice(0, sources), "src", "main", "resources");
	const name = `${path.basename(javaFile, ".java")}.hbm.xml`;
	let directory = path.join(resources, path.dirname(javaFile.slice(sources + JAVA_SOURCES.length)));
	for (;;) {
		if (hasFile(directory, name)) return path.join(directory, name);
		if (directory === resources) return undefined;
		directory = path.dirname(directory);
	}
}

// Listing the directory keeps a differently cased file from matching on a case-insensitive filesystem.
function hasFile(directory: string, name: string): boolean {
	try {
		return fs.readdirSync(directory).includes(name) && fs.statSync(path.join(directory, name)).isFile();
	} catch {
		return false;
	}
}

/** Mappings an earlier message on the current branch named, so `/resume`, `/fork`, and `/tree` keep to that history. */
function remindedMappings(ctx: ExtensionContext): Set<string> {
	const reminded = new Set<string>();
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom_message" && entry.customType === CUSTOM_TYPE && Array.isArray(entry.details)) {
			for (const mapping of entry.details) reminded.add(String(mapping));
		}
	}
	return reminded;
}

function reminderEntry(mappings: string[], cwd: string): CustomMessageEntryDraft {
	const names = mappings.map((mapping) => `\`${displayPath(mapping, cwd)}\``).join(", ");
	const text =
		mappings.length === 1
			? `Read the companion Hibernate mapping ${names} before reasoning about this entity's persistence behavior; it defines table/column mappings, relationships, fetching, cascades, filters, and ordering.`
			: `Read the companion Hibernate mappings ${names} before reasoning about these entities' persistence behavior; they define table/column mappings, relationships, fetching, cascades, filters, and ordering.`;
	return {
		type: "custom_message",
		customType: CUSTOM_TYPE,
		content: `<system-reminder name="${CUSTOM_TYPE}">\n${text}\n</system-reminder>`,
		display: true,
		details: mappings,
	};
}

/** Relative to cwd, or absolute when the mapping is outside it. */
function displayPath(file: string, cwd: string): string {
	const relative = path.relative(cwd, file);
	const outside = relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
	return outside ? file : relative;
}
