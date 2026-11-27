/**
 * Registers "guide": every loaded skill with a short summary, inserted into the
 * chat as a TUI-only entry — once when a session starts, and again on /guide.
 *
 * Custom entries do not participate in LLM context, so the index never reaches
 * the model, and unlike the widget it replaces, it stays in the transcript for
 * scrollback and resumed sessions. The renderer collects the list on every
 * frame: session_start fires before skill discovery finishes, so a list
 * captured at append time would miss skills that load late. One line per skill;
 * pi-tui's Text wraps it to the terminal width, so there is no width math here.
 */
import type {
	ExtensionAPI,
	ExtensionContext,
	SlashCommandInfo,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";

const ENTRY_TYPE = "guide";
const DEFAULT_MAX_SUMMARY_LENGTH = 30;
const FOOTER = "/guide inserts this again · edit extensions/skill-guide.ts";
const DEFAULT_PINNED_SKILLS: string[] = [];

// Single source of truth for the guide: edit values here, then /reload.
// hiddenSkills supports exact skill names or "prefix*" globs. pinnedSkills
// always stays visible even when matched by hiddenSkills (default: none).
const DEFAULT_SKILL_GUIDE_CONFIG: SkillGuideConfig = {
	title: "Skill index",
	showOnStartup: true,
	maxSummaryLength: DEFAULT_MAX_SUMMARY_LENGTH,
	hiddenSkills: [],
	pinnedSkills: [...DEFAULT_PINNED_SKILLS],
	summaryOverrides: {
		"blast-radius": "What could this diff break?",
		buku: "Bookmark search/add/cleanup.",
		"codebase-search": "Where is X? Who calls X?",
		grilling: "Want your idea challenged.",
		handoff: "Passing work to next session.",
		planning: "Feature needs a plan first.",
		"show-me": "Explain with visuals.",
		tdd: "Bug fix, failing test first.",
		"test-audit": "Which tests to cut.",
	},
};

export interface SkillGuideConfig {
	title: string;
	showOnStartup: boolean;
	maxSummaryLength: number;
	summaryOverrides: Record<string, string>;
	hiddenSkills: string[];
	pinnedSkills: string[];
}

export interface SkillGuideEntry {
	command: string;
	skill: string;
	summary: string;
}

type SkillGuideTheme = Pick<Theme, "bold" | "fg">;
type GuideContext = Pick<ExtensionContext, "hasUI" | "mode" | "ui">;
type ConfigLoader = () => SkillGuideConfig;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalBoolean(value: unknown, fallback: boolean, path: string): boolean {
	if (value === undefined) return fallback;
	if (typeof value !== "boolean") throw new Error(`${path} must be a boolean`);
	return value;
}

function optionalString(value: unknown, fallback: string, path: string): string {
	if (value === undefined) return fallback;
	if (typeof value !== "string" || value.trim() === "") {
		throw new Error(`${path} must be a non-empty string`);
	}
	return value.trim();
}

function optionalStringArray(value: unknown, fallback: string[], path: string): string[] {
	if (value === undefined) return [...fallback];
	if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string" && entry.trim() !== "")) {
		throw new Error(`${path} must be an array of non-empty strings`);
	}
	return (value as string[]).map((entry) => entry.trim());
}

export function parseSkillGuideConfig(value: unknown): SkillGuideConfig {
	if (!isRecord(value)) throw new Error("skill guide config must be an object");

	const maxSummaryLength = value["maxSummaryLength"] ?? DEFAULT_MAX_SUMMARY_LENGTH;
	if (!Number.isInteger(maxSummaryLength) || (maxSummaryLength as number) < 24) {
		throw new Error("maxSummaryLength must be an integer of at least 24");
	}

	const summaryOverrides: Record<string, string> = {};
	if (value["summaryOverrides"] !== undefined) {
		if (!isRecord(value["summaryOverrides"])) {
			throw new Error("summaryOverrides must be an object");
		}

		for (const [skill, summary] of Object.entries(value["summaryOverrides"])) {
			if (typeof summary !== "string" || summary.trim() === "") {
				throw new Error(`summaryOverrides.${skill} must be a non-empty string`);
			}
			summaryOverrides[skill] = summary.trim();
		}
	}

	return {
		title: optionalString(value["title"], "Skill index", "title"),
		showOnStartup: optionalBoolean(value["showOnStartup"], true, "showOnStartup"),
		maxSummaryLength: maxSummaryLength as number,
		summaryOverrides,
		hiddenSkills: optionalStringArray(value["hiddenSkills"], [], "hiddenSkills"),
		pinnedSkills: optionalStringArray(value["pinnedSkills"], DEFAULT_PINNED_SKILLS, "pinnedSkills"),
	};
}

export function loadSkillGuideConfig(): SkillGuideConfig {
	return parseSkillGuideConfig({
		...DEFAULT_SKILL_GUIDE_CONFIG,
		hiddenSkills: [...DEFAULT_SKILL_GUIDE_CONFIG.hiddenSkills],
		pinnedSkills: [...DEFAULT_SKILL_GUIDE_CONFIG.pinnedSkills],
		summaryOverrides: { ...DEFAULT_SKILL_GUIDE_CONFIG.summaryOverrides },
	});
}

export function shortenSkillSummary(description: string | undefined, maxLength: number): string {
	const normalized = description?.replace(/\s+/g, " ").trim() || "No summary provided.";
	const sentenceEnd = normalized.search(/[.!?](?:\s|$)/);
	const firstSentence = sentenceEnd >= 0 ? normalized.slice(0, sentenceEnd + 1) : normalized;
	const candidate = firstSentence.length >= 20 ? firstSentence : normalized;

	if (candidate.length <= maxLength) return candidate;

	const slice = candidate.slice(0, Math.max(1, maxLength - 1));
	const lastSpace = slice.lastIndexOf(" ");
	const cutoff = lastSpace >= Math.floor(maxLength * 0.6) ? lastSpace : slice.length;
	return `${slice.slice(0, cutoff).trimEnd()}…`;
}

function baseSkillName(commandName: string): string {
	const withoutPrefix = commandName.startsWith("skill:") ? commandName.slice("skill:".length) : commandName;
	return withoutPrefix.replace(/:\d+$/, "");
}

function matchesSkillPattern(pattern: string, skill: string, commandName: string): boolean {
	if (pattern.endsWith("*")) {
		const prefix = pattern.slice(0, -1);
		return skill.startsWith(prefix) || commandName.startsWith(prefix);
	}
	return skill === pattern || commandName === pattern;
}

export function isSkillHidden(skill: string, commandName: string, config: SkillGuideConfig): boolean {
	if (config.pinnedSkills.some((pinned) => skill === pinned || commandName === pinned)) return false;
	return config.hiddenSkills.some((pattern) => matchesSkillPattern(pattern, skill, commandName));
}

export function collectSkillGuideEntries(
	commands: SlashCommandInfo[],
	config: SkillGuideConfig,
): SkillGuideEntry[] {
	return commands
		.filter((command) => command.source === "skill")
		.filter((command) => !isSkillHidden(baseSkillName(command.name), command.name, config))
		.map((command): SkillGuideEntry => {
			const skill = baseSkillName(command.name);
			const invocationName = command.name.startsWith("skill:") ? command.name : `skill:${command.name}`;
			const override = config.summaryOverrides[command.name] ?? config.summaryOverrides[skill];
			return {
				command: `/${invocationName}`,
				skill,
				summary: shortenSkillSummary(override ?? command.description, config.maxSummaryLength),
			};
		})
		.sort((left, right) => left.command.localeCompare(right.command));
}

/**
 * The entry's text: a heading, one line per skill with the commands in a padded
 * column, and how to insert it again. pi-tui's Text wraps each line, so nothing
 * here measures the terminal.
 */
export function renderSkillGuideLines(
	entries: SkillGuideEntry[],
	config: SkillGuideConfig,
	theme: SkillGuideTheme,
): string[] {
	const commandWidth = Math.max(0, ...entries.map((entry) => entry.command.length));
	const lines = [theme.fg("accent", theme.bold(`◆ ${config.title} · ${entries.length} loaded`))];
	for (const entry of entries) {
		const command = entry.command.padEnd(commandWidth);
		lines.push(`  ${theme.fg("accent", command)}  ${theme.fg("muted", entry.summary)}`);
	}
	lines.push("");
	lines.push(theme.fg("dim", FOOTER));
	return lines;
}

/** Renders the current list on every frame, so skills that load after startup still appear. */
function guideComponent(pi: ExtensionAPI, config: SkillGuideConfig, theme: SkillGuideTheme): Component {
	const text = new Text("", 1, 0);
	return {
		render(width: number): readonly string[] {
			text.setText(renderSkillGuideLines(collectSkillGuideEntries(pi.getCommands(), config), config, theme).join("\n"));
			return text.render(width);
		},
		invalidate(): void {
			text.invalidate();
		},
	};
}

export function registerSkillGuide(pi: ExtensionAPI, loadConfig: ConfigLoader = loadSkillGuideConfig): void {
	let config: SkillGuideConfig | undefined;
	let configError: string | undefined;
	try {
		config = loadConfig();
	} catch (error) {
		configError = error instanceof Error ? error.message : String(error);
	}

	const fail = (ctx: GuideContext): void => {
		if (ctx.hasUI) ctx.ui.notify(`Skill guide config error: ${configError}`, "error");
	};

	// TUI only: print, JSON, and RPC sessions get no entry for a guide they cannot show.
	const insertGuide = (ctx: GuideContext): void => {
		if (!config) {
			fail(ctx);
			return;
		}
		if (ctx.mode !== "tui") return;
		pi.appendEntry(ENTRY_TYPE);
	};

	pi.registerEntryRenderer(ENTRY_TYPE, (_entry, _options, theme) =>
		config ? guideComponent(pi, config, theme) : undefined,
	);

	pi.on("session_start", (event, ctx) => {
		if (event.reason !== "startup") return;
		if (!config) {
			fail(ctx);
			return;
		}
		if (config.showOnStartup) insertGuide(ctx);
	});

	pi.registerCommand("guide", {
		description: "Insert the skill index into the chat (not sent to the model)",
		handler: async (_args, ctx) => insertGuide(ctx),
	});
}

export default function skillGuideExtension(pi: ExtensionAPI): void {
	registerSkillGuide(pi);
}
