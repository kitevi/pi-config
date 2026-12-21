import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { assert, describe, it } from "vitest";
import { stripModelInfoFromFooterLine } from "../extensions/footer-veil.ts";

void describe("footer-veil model boundary", () => {
	void it.each([
		["↑1k ↓2k 9.2%/1.0M (auto)        (provider) long-model • max", "↑1k ↓2k 9.2%/1.0M (auto)"],
		["↑1k 9.2%/1.0M  MODEL_TRUNCATED", "↑1k 9.2%/1.0M"],
		["↑1k 9.2%/1.0M", "↑1k 9.2%/1.0M"],
	])("retains only the stats in %s", (line, expected) => {
		assert.strictEqual(stripVTControlCharacters(stripModelInfoFromFooterLine(line)), expected);
	});

	void it("preserves colored stats while dropping the model", () => {
		const line = "\x1b[2m↑1k \x1b[33m80.0%/1.0M\x1b[0m\x1b[2m       MODEL\x1b[0m";
		const result = stripModelInfoFromFooterLine(line);
		assert.include(result, "\x1b[33m80.0%/1.0M");
		assert.notInclude(result, "MODEL");
		assert.strictEqual(visibleWidth(result), visibleWidth("↑1k 80.0%/1.0M"));
		assert.isTrue(result.endsWith("\x1b[0m"));
	});
});
