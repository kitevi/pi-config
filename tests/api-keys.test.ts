import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import apiKeys, { TRACKED_API_KEYS, renderApiKeysNoticeLines } from "../extensions/api-keys.ts";

const ENTRY_TYPE = "api-keys-notice";
const ALL_KEYS = ["FIREWORKS_API_KEY", "CORALBRICKS_API_KEY", "ROUTERPLUS_API_KEY", "DEPLOY_API_KEY", "KEENABLE_API_KEY"];

const plainTheme = { fg: (_color: string, text: string) => text };
const KEENABLE_BODY =
	"Export any you want and restart pi to enable them. KEENABLE_API_KEY is optional: Keenable still works keyless with per-IP rate limits.";
const PROVIDERS_BODY = "Export any you want and restart pi to enable those providers.";

type Handler = (event: unknown, ctx: unknown) => unknown;

type SessionOptions = { reason?: string; mode?: string };

function load() {
	for (const name of ALL_KEYS) vi.stubEnv(name, undefined);
	const entries: Array<[string, unknown]> = [];
	const renderers = new Map<string, (entry: { data: unknown }, options: unknown, theme: unknown) => unknown>();
	let onSessionStart: Handler | undefined;
	apiKeys({
		registerEntryRenderer: (type: string, renderer: (entry: { data: unknown }, options: unknown, theme: unknown) => unknown) => void renderers.set(type, renderer),
		on: (event: string, handler: Handler) => {
			if (event === "session_start") onSessionStart = handler;
		},
		appendEntry: (customType: string, data: unknown) => void entries.push([customType, data]),
	} as never);
	const start = (options: SessionOptions = {}) =>
		onSessionStart?.(
			{ type: "session_start", reason: options.reason ?? "startup" },
			{ mode: options.mode ?? "tui" },
		);
	return { entries, renderers, start };
}

function collapse(lines: string[]): string {
	return lines.join(" ").replace(/\s+/g, " ").trim();
}

void describe("api-keys startup notice", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	void it("tracks exactly the five expected variables, leaving opendesign and opencode out", () => {
		expect(TRACKED_API_KEYS).toEqual(ALL_KEYS);
	});

	void it("appends one custom entry naming the missing variables in fixed order at TUI startup", () => {
		const pi = load();
		vi.stubEnv("CORALBRICKS_API_KEY", "cb_key");
		vi.stubEnv("KEENABLE_API_KEY", "keen_test");
		pi.start();
		expect(pi.entries).toEqual([[ENTRY_TYPE, { missing: ["FIREWORKS_API_KEY", "ROUTERPLUS_API_KEY", "DEPLOY_API_KEY"] }]]);

		const allMissing = load();
		allMissing.start();
		expect(allMissing.entries).toEqual([[ENTRY_TYPE, { missing: ALL_KEYS }]]);
	});

	void it("appends nothing when every tracked key is set, even with opendesign or OpenCode unset", () => {
		const pi = load();
		for (const name of ALL_KEYS) vi.stubEnv(name, "set-key");
		vi.stubEnv("OPENDESIGN_API_KEY", "");
		vi.stubEnv("OPENCODE_API_KEY", "");
		pi.start();
		expect(pi.entries).toEqual([]);
	});

	void it("counts an empty key value as missing", () => {
		const pi = load();
		for (const name of ALL_KEYS) vi.stubEnv(name, "set-key");
		vi.stubEnv("KEENABLE_API_KEY", "");
		pi.start();
		expect(pi.entries).toEqual([[ENTRY_TYPE, { missing: ["KEENABLE_API_KEY"] }]]);
	});

	void it("shows nothing on new, resumed, forked, or reloaded sessions, or outside the TUI", () => {
		const pi = load();
		for (const reason of ["new", "resume", "fork", "reload"]) pi.start({ reason });
		for (const mode of ["print", "json", "rpc"]) pi.start({ mode });
		expect(pi.entries).toEqual([]);
	});

	void it("draws the variable names and the tailored body, wrapped to the terminal width", () => {
		const withKeenable = collapse(
			renderApiKeysNoticeLines(
				{ missing: ["FIREWORKS_API_KEY", "KEENABLE_API_KEY"] },
				plainTheme,
				200,
			),
		);
		expect(withKeenable).toBe(`API keys not set: FIREWORKS_API_KEY, KEENABLE_API_KEY ${KEENABLE_BODY}`);

		const providersOnly = collapse(
			renderApiKeysNoticeLines(
				{ missing: ["CORALBRICKS_API_KEY", "ROUTERPLUS_API_KEY", "DEPLOY_API_KEY"] },
				plainTheme,
				200,
			),
		);
		expect(providersOnly).toBe(`API keys not set: CORALBRICKS_API_KEY, ROUTERPLUS_API_KEY, DEPLOY_API_KEY ${PROVIDERS_BODY}`);

		for (const data of [{ missing: ALL_KEYS }, { missing: ["KEENABLE_API_KEY"] }, { missing: ["DEPLOY_API_KEY"] }]) {
			for (const width of [100, 80, 24, 3, 2, 1]) {
				for (const line of renderApiKeysNoticeLines(data, plainTheme, width)) {
					expect(visibleWidth(line)).toBeLessThanOrEqual(width);
				}
			}
		}
	});

	void it("draws safely from any stored data without throwing, and renders from entries independent of current env", () => {
		const renderer = load().renderers.get(ENTRY_TYPE);
		expect(renderer).toBeDefined();
		for (const name of ALL_KEYS) vi.stubEnv(name, "now-set");

		for (const data of [undefined, null, 42, "x", { missing: "KEY" }, { missing: [null, 42] }, {}]) {
			expect(() => renderApiKeysNoticeLines(data, plainTheme, 80)).not.toThrow();
		}

		const component = renderer?.({ data: { missing: ["ROUTERPLUS_API_KEY"] } }, {}, plainTheme) as { render(width: number): string[] };
		expect(collapse(component.render(120))).toContain("API keys not set: ROUTERPLUS_API_KEY");
		for (const line of component.render(40)) expect(visibleWidth(line)).toBeLessThanOrEqual(40);
	});
});
