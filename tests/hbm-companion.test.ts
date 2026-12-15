import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, assert, beforeEach, describe, it } from "vitest";
import plugin from "../extensions/hbm-companion.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;
interface Draft {
	type: string;
	customType?: string;
	content?: unknown;
	display?: boolean;
	details?: unknown;
}

const FOO_MAPPING = "`src/main/resources/entities/Foo.hbm.xml`";

let root: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "hbm-companion-"));
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

function touch(relative: string): string {
	const absolute = path.join(root, relative);
	fs.mkdirSync(path.dirname(absolute), { recursive: true });
	fs.writeFileSync(absolute, "");
	return absolute;
}

function fooEntity(): string {
	touch("src/main/resources/entities/Foo.hbm.xml");
	return touch("src/main/java/entities/Foo.java");
}

/** One extension runtime over a session branch that keeps whatever `turn_end` commits. */
function session(options: { cwd?: string; branch?: Draft[] } = {}) {
	const handlers = new Map<string, Handler>();
	plugin({ on: (event: string, handler: Handler) => handlers.set(event, handler) } as never);
	const branch = options.branch ?? [];
	const ctx = { cwd: options.cwd ?? root, sessionManager: { getBranch: () => branch } };
	const tool = (toolName: string, input: Record<string, unknown>, isError = false) => {
		handlers.get("tool_result")?.({ type: "tool_result", toolName, input, isError, content: [] }, ctx);
	};
	const endTurn = (outcome = "completed", entries: Draft[] = []): Draft[] => {
		const result = handlers.get("turn_end")?.({ type: "turn_end", outcome, entries }, ctx) as
			| { entries?: Draft[] }
			| undefined;
		const drafts = result?.entries ?? entries;
		branch.push(...drafts);
		return drafts;
	};
	const reminders = (drafts: Draft[]) => drafts.filter((draft) => draft.customType === "hbm-companion");
	return {
		branch,
		tool,
		read: (file: string, isError = false) => tool("read", { path: file }, isError),
		bash: (command: string, isError = false) => tool("bash", { command }, isError),
		endTurn,
		reminder(): string {
			const drafts = reminders(endTurn());
			assert.lengthOf(drafts, 1);
			const content = drafts[0]?.content;
			return typeof content === "string" ? content : assert.fail("expected the reminder text");
		},
		quiet(): void {
			assert.isEmpty(reminders(endTurn()));
		},
	};
}

void describe("hbm-companion", () => {
	void it("reminds once about the package-local mapping after the turn that read the entity", () => {
		const s = session();
		const java = fooEntity();
		s.read(java);
		assert.equal(
			s.reminder(),
			'<system-reminder name="hbm-companion">\nRead the companion Hibernate mapping `src/main/resources/entities/Foo.hbm.xml` before reasoning about this entity\'s persistence behavior; it defines table/column mappings, relationships, fetching, cascades, filters, and ordering.\n</system-reminder>',
		);
		s.read(java);
		s.quiet();
	});

	void it("adds a displayed custom message after the drafts other extensions proposed", () => {
		const s = session();
		s.read(fooEntity());
		const other: Draft = { type: "custom", customType: "other" };
		const drafts = s.endTurn("completed", [other]);
		assert.lengthOf(drafts, 2);
		assert.strictEqual(drafts[0], other);
		assert.include(drafts[1], { type: "custom_message", customType: "hbm-companion", display: true });
	});

	void it("reminds when a bash command names the entity, even when the command fails", () => {
		const s = session();
		fooEntity();
		s.bash("sed -n '1,80p' src/main/java/entities/Foo.java | grep -n Column", true);
		assert.include(s.reminder(), FOO_MAPPING);
	});

	void it("reminds when grep searches inside the entity file, not across a directory", () => {
		const s = session();
		const java = fooEntity();
		s.tool("grep", { pattern: "Column", path: "src/main/java/entities" });
		s.tool("grep", { pattern: "Column", glob: "**/Foo.java" });
		s.quiet();
		s.tool("grep", { pattern: "Column", path: java });
		assert.include(s.reminder(), FOO_MAPPING);
	});

	void it("finds the Java path in quoted, option, and git object arguments", () => {
		fooEntity();
		for (const command of [
			'cat "src/main/java/entities/Foo.java"',
			"git show HEAD:src/main/java/entities/Foo.java",
			"tool --file=src/main/java/entities/Foo.java",
			"python3 -c \"print(open('src/main/java/entities/Foo.java').read())\"",
		]) {
			const s = session();
			s.bash(command);
			assert.include(s.reminder(), FOO_MAPPING, command);
		}
	});

	void it("does not expand globs, braces, or variables in bash commands", () => {
		const s = session();
		fooEntity();
		for (const command of [
			"cat src/main/java/entities/*.java",
			"cat src/main/java/entities/{Foo,Bar}.java",
			"cat $SRC/main/java/entities/Foo.java",
			"rg Column --glob '*.java'",
			"cat src/main/java/entities/Foo.java.orig",
			"ls src/main/java/entities",
		]) {
			s.bash(command);
		}
		s.quiet();
	});

	void it("names every mapping a turn showed in one message", () => {
		const s = session();
		const foo = fooEntity();
		touch("src/main/resources/entities/Bar.hbm.xml");
		const bar = touch("src/main/java/entities/Bar.java");
		s.read(foo);
		s.bash(`cat ${foo} ${bar}`);
		assert.equal(
			s.reminder(),
			'<system-reminder name="hbm-companion">\nRead the companion Hibernate mappings `src/main/resources/entities/Foo.hbm.xml`, `src/main/resources/entities/Bar.hbm.xml` before reasoning about these entities\' persistence behavior; they define table/column mappings, relationships, fetching, cascades, filters, and ordering.\n</system-reminder>',
		);
	});

	void it("shares suppression between read and bash", () => {
		const s = session();
		const java = fooEntity();
		s.read(java);
		assert.include(s.reminder(), FOO_MAPPING);
		s.bash(`cat ${java}`);
		s.quiet();
	});

	void it("drops the mappings of an aborted or failed turn, so a later read reminds", () => {
		const java = fooEntity();
		for (const outcome of ["aborted", "error"]) {
			const s = session();
			s.read(java);
			assert.isEmpty(s.endTurn(outcome));
			s.quiet();
			s.read(java);
			assert.include(s.reminder(), FOO_MAPPING, outcome);
		}
	});

	void it("follows the reminders on the session branch, not the extension runtime", () => {
		const java = fooEntity();
		const first = session();
		first.read(java);
		assert.include(first.reminder(), FOO_MAPPING);
		const resumed = session({ branch: first.branch });
		resumed.read(java);
		resumed.quiet();
		const fresh = session();
		fresh.read(java);
		assert.include(fresh.reminder(), FOO_MAPPING);
	});

	void it("ignores other tools, failed calls, non-Java files, and missing paths", () => {
		const s = session();
		const java = fooEntity();
		s.tool("find", { pattern: "**/Foo.java" });
		s.tool("code_search", { query: "Foo", path: java });
		s.tool("grep", { path: java, pattern: "Column(" }, true);
		s.read(java, true);
		s.read("src/main/java/entities/Foo.txt");
		s.tool("read", {});
		s.tool("bash", {});
		s.quiet();
		s.read(java);
		assert.include(s.reminder(), FOO_MAPPING);
	});

	void it("finds a parent package's mapping for a nested entity package", () => {
		const s = session();
		touch("core/src/main/resources/app/entities/AuditLog.hbm.xml");
		s.read(touch("core/src/main/java/app/entities/logs/audit/AuditLog.java"));
		assert.include(s.reminder(), "`core/src/main/resources/app/entities/AuditLog.hbm.xml`");
	});

	void it("prefers the nearest package mapping over a parent mapping", () => {
		const s = session();
		touch("src/main/resources/entities/nested/Foo.hbm.xml");
		touch("src/main/resources/entities/Foo.hbm.xml");
		s.read(touch("src/main/java/entities/nested/Foo.java"));
		assert.include(s.reminder(), "`src/main/resources/entities/nested/Foo.hbm.xml`");
	});

	void it("does not let an unrelated class with the same name use up the entity's reminder", () => {
		const s = session();
		touch("src/main/resources/app/entities/Document.hbm.xml");
		s.read(touch("src/main/java/app/web/utils/Document.java"));
		s.quiet();
		s.read(touch("src/main/java/app/entities/Document.java"));
		assert.include(s.reminder(), "`src/main/resources/app/entities/Document.hbm.xml`");
	});

	void it("keeps mappings and suppression local to each module", () => {
		const s = session();
		for (const module of ["moduleA", "moduleB"]) {
			touch(`${module}/src/main/resources/entities/Foo.hbm.xml`);
			s.read(touch(`${module}/src/main/java/entities/Foo.java`));
			assert.include(s.reminder(), `\`${module}/src/main/resources/entities/Foo.hbm.xml\``);
		}
		s.read(touch("moduleC/src/main/java/entities/Foo.java"));
		s.quiet();
	});

	void it("stops at the resources root and ignores copied build mappings", () => {
		const s = session();
		const java = touch("src/main/java/entities/Foo.java");
		for (const mapping of ["src/main/Foo.hbm.xml", "target/classes/entities/Foo.hbm.xml", "copied/Foo.hbm.xml"]) {
			touch(mapping);
		}
		s.read(java);
		s.quiet();
		touch("src/main/resources/Foo.hbm.xml");
		s.read(java);
		assert.include(s.reminder(), "`src/main/resources/Foo.hbm.xml`");
	});

	void it("normalizes relative paths and shares suppression with absolute paths", () => {
		const s = session();
		const java = fooEntity();
		s.read("./src/main/java/entities/../entities/Foo.java");
		assert.include(s.reminder(), FOO_MAPPING);
		s.read(java);
		s.quiet();
	});

	void it("shows the absolute mapping path when the mapping is outside cwd", () => {
		const s = session({ cwd: path.join(root, "elsewhere") });
		const mapping = touch("module/src/main/resources/Foo.hbm.xml");
		s.read(touch("module/src/main/java/Foo.java"));
		assert.include(s.reminder(), `\`${mapping}\``);
	});

	void it("ignores Java files outside the Maven main source tree", () => {
		const s = session();
		touch("src/main/resources/Foo.hbm.xml");
		for (const java of ["Foo.java", "src/test/java/Foo.java", "target/classes/Foo.java"]) {
			s.read(touch(java));
		}
		s.quiet();
	});

	void it("requires the exact file name case", () => {
		const s = session();
		const java = touch("src/main/java/Foo.java");
		const lowercase = touch("src/main/resources/foo.hbm.xml");
		s.read(java);
		s.quiet();
		fs.unlinkSync(lowercase);
		touch("src/main/resources/Foo.hbm.xml");
		s.read(java);
		assert.include(s.reminder(), "`src/main/resources/Foo.hbm.xml`");
	});

	void it("does not treat a directory as a mapping", () => {
		const s = session();
		fs.mkdirSync(path.join(root, "src/main/resources/Foo.hbm.xml"), { recursive: true });
		s.read(touch("src/main/java/Foo.java"));
		s.quiet();
	});

	void it("reminds for any class name that has a mapping", () => {
		const s = session();
		touch("src/main/resources/Basic.hbm.xml");
		s.read(touch("src/main/java/Basic.java"));
		assert.include(s.reminder(), "`src/main/resources/Basic.hbm.xml`");
	});
});
