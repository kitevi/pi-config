/**
 * Names the saved full text, and how to search it, where pi cut a long codemode return.
 *
 * Over a script's `max_output_tokens` budget, pi keeps the start and the end of the return, saves the full text
 * to a temp file, and names that file in a last line. Models skipped that line, so the path goes into the gap too.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const HINT =
	"You already have the text before and after this gap. Get what you still need in one call: use tools.bash to run node on the full text and print only the lines, fields, or character range you need. Do not rerun the original command.";

export default function (pi: ExtensionAPI): void {
	pi.on("tool_result", (event) => {
		const path = (event.details as { fullOutputPath?: string } | undefined)?.fullOutputPath;
		if (event.toolName !== "codemode" || event.parentToolCallId !== undefined || !path) return undefined;
		const content = event.content.map((block) =>
			block.type === "text"
				? { ...block, text: block.text.replace(/…\d+ tokens truncated…/, (cut) => `\n\n${cut} Full text: ${path}\n${HINT}\n\n`) }
				: block,
		);
		return { content, ...(event.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }) };
	});
}
