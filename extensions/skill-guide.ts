/**
 * Registers "guide": when to use each loaded skill, inserted into the chat as a
 * TUI-only entry — once when a session starts, and again on /guide.
 *
 * Custom entries do not participate in LLM context, and this one stores no data:
 * its text exists only in the renderer, so the index never reaches the model. It
 * stays in the transcript for scrollback and resumed sessions. The renderer
 * collects the list on every frame: session_start fires before skill discovery
 * finishes, so a list captured at append time would miss skills that load late.
 * It never throws: pi keeps drawing the entries built before a reload or session
 * replacement, when this extension's pi is already invalidated, so a frame in
 * that window draws the last list read.
 * It also lays the list out for the current width on every frame: names and
 * when text in two columns where every row fits on one line, else each name on
 * its own line with its when text indented below.
 */
import type {
	ExtensionAPI,
	ExtensionContext,
	SlashCommandInfo,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { type Component, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

const ENTRY_TYPE = "guide";
const DEFAULT_TITLE = "Skills · when to use each";
const DEFAULT_MAX_SUMMARY_LENGTH = 30;
const FOOTER = ["/skill:<name> runs one", "/guide shows this again"];
// pi-fabric contributes its skill tree as one directory, so its other skills
// cannot be unloaded; the guide hides all but the one the model may load.
const DEFAULT_PINNED_SKILLS: string[] = ["fabric-exec"];

// Layout, in terminal columns.
const MARGIN = 1; // each side, like pi's own status lines
const ROW_INDENT = 2; // skill names, under the title
const COLUMN_GAP = 2; // between a name and its when text
const STACK_INDENT = 4; // when text below its name, when the columns do not fit

// Single source of truth for the guide: edit values here, then /reload.
// hiddenSkills supports exact skill names or "prefix*" globs. pinnedSkills
// always stays visible even when matched by hiddenSkills (default: none).
const DEFAULT_SKILL_GUIDE_CONFIG: SkillGuideConfig = {
	title: DEFAULT_TITLE,
	showOnStartup: true,
	maxSummaryLength: DEFAULT_MAX_SUMMARY_LENGTH,
	hiddenSkills: ["fabric-*"],
	pinnedSkills: [...DEFAULT_PINNED_SKILLS],
	// Each summary says when to reach for the skill: a lowercase clause that
	// completes "use it when", with no final period. Skills without one show the
	// first sentence of their own description.
	summaryOverrides: {
		"blast-radius": "you don't trust a diff",
		buku: "you save or find a bookmark",
		"codebase-search": "you need a call graph",
		grilling: "an idea needs pushback",
		handoff: "a new session takes over",
		planning: "a feature needs a plan first",
		"show-me": "a picture would help",
		tdd: "a bug needs a test first",
		"test-audit": "tests may be dead weight",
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
		title: optionalString(value["title"], DEFAULT_TITLE, "title"),
		showOnStartup: optionalBoolean(value["showOnStartup"], true, "showOnStartup"),
		maxSummaryLength: maxSummaryLength as number,
		summaryOverrides,
		hiddenSkills: optionalStringArray(value["hiddenSkills"], [], "hiddenSkills"),
		pinnedSkills: optionalStringArray(value["pinnedSkills"], [], "pinnedSkills"),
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

/** The name a row shows: the command without "/skill:", as pi lists skills and matches them in autocomplete. */
function displayName(entry: SkillGuideEntry): string {
	return entry.command.replace(/^\/skill:/, "");
}

/**
 * The entry's lines for a terminal `width` columns wide, margin included: the
 * title, the skills, and how to run one or see the list again.
 *
 * When every row fits on one line, the names form a column with the when text
 * beside them. Otherwise each name takes its own line with its when text
 * indented below, so a narrow terminal never wraps text back under the names.
 * Every line is wrapped to the width, because pi stops when a line is wider
 * than the terminal.
 */
export function renderSkillGuideLines(
	entries: SkillGuideEntry[],
	config: SkillGuideConfig,
	theme: SkillGuideTheme,
	width: number,
): string[] {
	const margin = Math.min(MARGIN, Math.max(0, Math.floor((width - 1) / 2)));
	const inner = Math.max(1, width - margin * 2);
	const lines: string[] = [];
	const add = (text: string, indent = 0): void => {
		const step = Math.max(0, Math.min(indent, inner - 1));
		for (const line of wrapTextWithAnsi(text, inner - step)) {
			lines.push(" ".repeat(margin + step) + line);
		}
	};

	add(theme.bold(theme.fg("accent", config.title)));

	const names = entries.map(displayName);
	const nameWidth = Math.max(0, ...names.map((name) => visibleWidth(name)));
	const columns = entries.every(
		(entry) => ROW_INDENT + nameWidth + COLUMN_GAP + visibleWidth(entry.summary) <= inner,
	);
	entries.forEach((entry, index) => {
		const name = names[index] ?? entry.skill;
		if (columns) {
			const padded = name + " ".repeat(nameWidth - visibleWidth(name) + COLUMN_GAP);
			add(theme.fg("accent", padded) + theme.fg("muted", entry.summary), ROW_INDENT);
		} else {
			add(theme.fg("accent", name), ROW_INDENT);
			add(theme.fg("muted", entry.summary), STACK_INDENT);
		}
	});
	if (entries.length === 0) add(theme.fg("muted", "no skills loaded"), ROW_INDENT);

	lines.push("");
	const footer = FOOTER.join(" · ");
	for (const part of visibleWidth(footer) <= inner ? [footer] : FOOTER) add(theme.fg("dim", part));
	return lines;
}

/**
 * Reads the current skill commands and remembers them.
 *
 * A renderer runs outside pi's extension error handling, and pi keeps drawing the
 * entries built before a reload or session replacement, whose captured pi is
 * invalidated: every call through it throws. A throw there reaches the process's
 * uncaughtException handler and exits pi, so that window keeps the last list read
 * and the next frame with a live pi refreshes it.
 */
function commandCache(pi: ExtensionAPI): () => SlashCommandInfo[] {
	let commands: SlashCommandInfo[] = [];
	return () => {
		try {
			commands = pi.getCommands();
		} catch {
			// A replaced runtime invalidated this pi; the entry still has to draw.
		}
		return commands;
	};
}

/** Lays out the current list on every frame, so late skills and terminal resizes both show. */
function guideComponent(
	commands: () => SlashCommandInfo[],
	config: SkillGuideConfig,
	theme: SkillGuideTheme,
): Component {
	return {
		render(width: number): readonly string[] {
			return renderSkillGuideLines(collectSkillGuideEntries(commands(), config), config, theme, width);
		},
		invalidate(): void {},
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

	// One cache for the extension instance, so every guide entry shares what was last read.
	const commands = commandCache(pi);
	pi.registerEntryRenderer(ENTRY_TYPE, (_entry, _options, theme) =>
		config ? guideComponent(commands, config, theme) : undefined,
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
		description: "Show when to use each skill (not sent to the model)",
		handler: async (_args, ctx) => insertGuide(ctx),
	});
}

export default function skillGuideExtension(pi: ExtensionAPI): void {
	registerSkillGuide(pi);
}
