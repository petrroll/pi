/**
 * Persistent Mode Extension
 *
 * Codex-style persistent reasoning for GPT-6.3 Astra, as Codex and oh-my-pi implement it: the model
 * runs at the backend's `disabled` reasoning effort, which keeps it working on one task for hours, and
 * the harness supplies the deadline and the time. The hosted API variant
 * (`reasoning.experimental.persistent` with the `clock` tool) is not used.
 *
 * What it does while persistent mode is on:
 * - Sends `reasoning.effort: "disabled"` instead of the selected thinking level, and records it on
 *   each reply, so later requests replay the same effort (see "Why replies are relabeled" below).
 * - Adds a `persistent_mode` system prompt section with working instructions, and a
 *   `persistent_deadline` section with the turn's deadline, set when each user prompt starts a turn.
 * - Budget: by default Codex's bundled one, 24 hours renewed every 12 hours (only the deadline the
 *   model sees moves, so the turn has no hard limit). A budget given to the command, such as
 *   `/persistent 4h`, is a fixed deadline that is not renewed.
 * - After every tool batch, adds a hidden `<current_time_reminder>`, as Codex does before every
 *   request in persistent mode (its default reminder interval is one second). Codex sends it as a
 *   developer message; pi extensions can add it only as a hidden user-role message.
 * - Activates `curr_time` and `sleep` tools, like Codex's `clock` namespace.
 *
 * Why replies are relabeled: pi rebuilds the whole request from the session every time. Before each
 * earlier reply it writes a `configuration_update` item with the effort that reply was generated at,
 * read from `providerThinkingLevel`. OpenAI drops the reasoning of a reply when the input before it
 * differs from the request that produced it. If only the outgoing request were rewritten, the reply
 * would be generated after `disabled` but recorded, and later replayed, after `high`. Setting
 * `providerThinkingLevel: "disabled"` on the reply makes pi's own replay send the bytes that were sent.
 *
 * Usage:
 * - `pi -e examples/extensions/persistent-mode.ts --model openai-codex/gpt-6.3-astra`
 * - `/persistent` toggles, `/persistent on` and `/persistent off` set it.
 * - `/persistent 4h` (or `/persistent on 90m`, `2d`) turns it on with a fixed budget per turn;
 *   `/persistent on default` returns to the renewed 24-hour budget. A new budget applies from the
 *   next prompt.
 */

import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type ResponsesApi = "openai-codex-responses" | "openai-responses" | "azure-openai-responses";
/** Responses APIs whose payload shape this extension knows. */
const SUPPORTED_APIS = new Set<string>(["openai-codex-responses", "openai-responses", "azure-openai-responses"]);
/** Models whose backend offers the `disabled` (persistent) effort. Codex lists it for GPT-6.3 Astra. */
const SUPPORTED_MODEL_IDS = new Set(["gpt-6.3-astra"]);
const PERSISTENT_EFFORT = "disabled";
/** Codex's bundled persistent budget: 24 hours, with the model-visible deadline renewed every 12 hours. */
const DEFAULT_BUDGET_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RENEW_AFTER_MS = 12 * 60 * 60 * 1000;
/** Codex's default current-time reminder interval. */
const REMINDER_INTERVAL_MS = 1000;
const MAX_BUDGET_MS = 30 * 24 * 60 * 60 * 1000;
const DURATION_UNITS_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };
const MAX_SLEEP_MS = 12 * 60 * 60 * 1000;
const SLEEP_POLL_MS = 500;
const TOOL_NAMES = ["curr_time", "sleep"];
const STATE_ENTRY = "persistent-mode";

const INSTRUCTIONS = `Persistent mode is on. Keep working on the user's task until it is done and verified, or until the task deadline.
- Before giving a final answer, ask what you would do next if the user said "keep going". If that step is useful and within the request, take it, verify the result, and reassess.
- When an approach fails, question your assumptions and try another one. Use what each attempt taught you.
- While waiting for a long-running job, do other useful work first. Otherwise check on it with the sleep tool, at intervals that match its expected pace (often 1 to 3 minutes for active work), and back off when progress is slow.
- Use curr_time to check how much time is left before the deadline.
- Stay within the user's scope and permissions. Persistence does not authorize new or riskier actions. Do not create busywork or unrelated changes to fill the time.
- Share progress in commentary. Reserve the final answer for completed work or for a blocker that needs the user.`;

interface ConfigurationUpdate {
	type: "configuration_update";
	reasoning?: { effort?: unknown };
}

/** The fields of a Responses request body this extension reads or changes. */
interface ResponsesPayload {
	input?: ({ type?: unknown } | ConfigurationUpdate)[];
	reasoning?: { effort?: unknown };
}

interface PersistentState {
	enabled: boolean;
	/** Fixed budget per turn; absent for the default renewed budget. */
	budgetMs?: number;
}

export default function persistentMode(pi: ExtensionAPI) {
	let enabled = false;
	/** Fixed budget per turn set with the command; undefined for the default renewed budget. */
	let budgetMs: number | undefined;
	/** Deadline of the current user turn, in epoch milliseconds. */
	let deadline: number | undefined;
	/** When the deadline was last set or renewed. */
	let budgetStart: number | undefined;
	let lastReminder = 0;
	/** Whether the context of the request being built contains earlier replies with a recorded effort. */
	let effortHistory = false;
	/** Whether the request whose reply ends next was sent at the persistent effort. */
	let rewrote = false;

	pi.registerTool({
		name: "curr_time",
		label: "Current Time",
		description: "Return the current time in UTC and the time left until the task deadline.",
		parameters: Type.Object({}),
		defaultActive: false,
		async execute() {
			const now = Date.now();
			const lines = [`Current time: ${formatTime(now)}`];
			if (deadline !== undefined) {
				lines.push(`Task deadline: ${formatTime(deadline)} (${formatDuration(deadline - now)} left)`);
			}
			return { content: [{ type: "text", text: lines.join("\n") }], details: undefined };
		},
	});

	pi.registerTool({
		name: "sleep",
		label: "Sleep",
		description:
			"Pause for a duration. The sleep ends early when new input arrives for the active turn. Returns the elapsed wall-clock time.",
		parameters: Type.Object({
			duration_ms: Type.Integer({
				minimum: 1,
				maximum: MAX_SLEEP_MS,
				description: `How long to sleep in milliseconds, between 1 and ${MAX_SLEEP_MS}.`,
			}),
		}),
		defaultActive: false,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const started = Date.now();
			const reason = await sleepUntilInterrupted(params.duration_ms, signal, ctx);
			const elapsed = formatDuration(Date.now() - started);
			const text =
				reason === "elapsed"
					? `Slept for ${elapsed}.`
					: `Woke after ${elapsed}: ${reason === "input" ? "new input arrived" : "the turn was aborted"}.`;
			return { content: [{ type: "text", text }], details: undefined };
		},
	});

	pi.registerCommand("persistent", {
		description: "Persistent mode for GPT-6.3 Astra: on [budget], off, a budget such as 4h, or no argument to toggle",
		getArgumentCompletions: (prefix) =>
			["on", "off", "on default", "4h", "24h"]
				.filter((value) => value.startsWith(prefix))
				.map((value) => ({ value, label: value })),
		handler: async (args, ctx) => {
			const command = parseCommand(args);
			if (command.kind === "invalid") {
				ctx.ui.notify(command.message, "error");
				return;
			}
			const next = command.kind === "off" ? false : command.kind === "toggle" ? !enabled : true;
			if (next && !isSupported(ctx)) {
				ctx.ui.notify(`Persistent mode needs ${[...SUPPORTED_MODEL_IDS].join(", ")} on a Responses API.`, "error");
				return;
			}
			if (command.kind === "on") budgetMs = command.budget === "default" ? undefined : command.budget;
			setEnabled(next, ctx);
			pi.appendEntry<PersistentState>(STATE_ENTRY, { enabled, budgetMs });
			ctx.ui.notify(
				enabled ? `Persistent mode on, ${describeBudget(budgetMs)} per turn` : "Persistent mode off",
				"info",
			);
		},
	});

	pi.on("session_start", async (_event, ctx) => restore(ctx));
	pi.on("session_tree", async (_event, ctx) => restore(ctx));
	pi.on("model_select", async (_event, ctx) => updateStatus(ctx));

	pi.on("before_agent_start", async (event, ctx) => {
		const sections = event.systemPromptOptions.sections;
		if (!sections) return;
		if (!enabled || !isSupported(ctx)) {
			delete sections.persistent_mode;
			delete sections.persistent_deadline;
			return;
		}
		// A user prompt starts a new turn with a fresh budget; a run started by an extension message continues the turn.
		if (event.messageType === "user" || deadline === undefined) {
			budgetStart = Date.now();
			deadline = budgetStart + (budgetMs ?? DEFAULT_BUDGET_MS);
			lastReminder = budgetStart;
		}
		sections.persistent_mode = INSTRUCTIONS;
		sections.persistent_deadline = `Turn started: ${formatTime(budgetStart ?? Date.now())}\nTask deadline: ${formatTime(deadline)}`;
		updateStatus(ctx);
	});

	pi.on("turn_end", async (event, ctx) => {
		if (!enabled || !isSupported(ctx) || event.toolResults.length === 0 || deadline === undefined) return;
		const now = Date.now();
		// Only the default budget renews; a budget the user set is a fixed deadline.
		const renew = budgetMs === undefined && budgetStart !== undefined && now - budgetStart >= DEFAULT_RENEW_AFTER_MS;
		if (!renew && now - lastReminder < REMINDER_INTERVAL_MS) return;
		lastReminder = now;
		const lines = [`<current_time_reminder>It is ${formatTime(now)}.</current_time_reminder>`];
		if (renew) {
			budgetStart = now;
			deadline = now + DEFAULT_BUDGET_MS;
			lines.push(`Task deadline: ${formatTime(deadline)}. This replaces the previous task deadline.`);
		}
		updateStatus(ctx);
		return {
			entries: [
				...event.entries,
				{ type: "custom_message", customType: "persistent-time", content: lines.join("\n"), display: false },
			],
		};
	});

	pi.on("context", async (event, ctx) => {
		const model = ctx.model;
		effortHistory =
			model !== undefined &&
			event.messages.some(
				(message) =>
					message.role === "assistant" &&
					message.provider === model.provider &&
					message.model === model.id &&
					message.providerThinkingLevel !== undefined,
			);
		return undefined;
	});

	pi.on("before_provider_request", async (event, ctx) => {
		rewrote = false;
		const model = supportedModel(ctx);
		if (!enabled || model === undefined) return undefined;
		// Wire input: the payload is the provider's request body, typed by the adapter, not by this hook.
		const payload = event.payload as ResponsesPayload;
		if (payload.reasoning === undefined && !payload.input?.some(isConfigurationUpdate)) return undefined;
		rewrote = true;
		const midConversationEffort = model.compat?.supportsMidConvoEffort === true;
		return model.api === "openai-codex-responses"
			? withCodexEffort(payload, midConversationEffort, effortHistory)
			: withResponsesEffort(payload);
	});

	pi.on("message_end", async (event) => {
		if (!rewrote || event.message.role !== "assistant") return undefined;
		rewrote = false;
		return { message: { ...event.message, providerThinkingLevel: PERSISTENT_EFFORT } };
	});

	function restore(ctx: ExtensionContext): void {
		let state: PersistentState | undefined;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === STATE_ENTRY) state = entry.data as PersistentState;
		}
		deadline = undefined;
		budgetStart = undefined;
		budgetMs = state?.budgetMs;
		setEnabled(state?.enabled ?? false, ctx);
	}

	function setEnabled(next: boolean, ctx: ExtensionContext): void {
		enabled = next;
		if (!enabled) deadline = undefined;
		const active = new Set(pi.getActiveTools());
		for (const name of TOOL_NAMES) {
			if (enabled) active.add(name);
			else active.delete(name);
		}
		pi.setActiveTools([...active]);
		updateStatus(ctx);
	}

	function updateStatus(ctx: ExtensionContext): void {
		if (!enabled) {
			ctx.ui.setStatus("persistent", undefined);
			return;
		}
		if (!isSupported(ctx)) {
			ctx.ui.setStatus("persistent", "persistent (inactive on this model)");
			return;
		}
		const left = deadline === undefined ? "" : ` • ${formatDuration(deadline - Date.now())} left`;
		ctx.ui.setStatus("persistent", `persistent${left}`);
	}
}

/** The active model when persistent mode can run on it. */
function supportedModel(ctx: ExtensionContext): Model<ResponsesApi> | undefined {
	const model = ctx.model;
	if (model === undefined || !SUPPORTED_APIS.has(model.api) || !SUPPORTED_MODEL_IDS.has(model.id)) return undefined;
	// The api was checked against SUPPORTED_APIS, which TypeScript cannot narrow a Model through.
	return model as Model<ResponsesApi>;
}

function isSupported(ctx: ExtensionContext): boolean {
	return supportedModel(ctx) !== undefined;
}

type PersistentCommand =
	| { kind: "toggle" }
	| { kind: "off" }
	| { kind: "on"; budget?: number | "default" }
	| { kind: "invalid"; message: string };

/** Parse `/persistent` arguments: nothing, `on`, `off`, `on <budget>`, or `<budget>`. */
function parseCommand(args: string): PersistentCommand {
	const words = args
		.trim()
		.split(/\s+/)
		.filter((word) => word.length > 0);
	if (words.length === 0) return { kind: "toggle" };
	if (words.length === 1 && words[0] === "off") return { kind: "off" };
	const budgetWord = words[0] === "on" ? words[1] : words[0];
	if (words.length > (words[0] === "on" ? 2 : 1))
		return { kind: "invalid", message: "Usage: /persistent [on [budget] | off | budget]" };
	if (budgetWord === undefined) return { kind: "on" };
	if (budgetWord === "default") return { kind: "on", budget: "default" };
	const budget = parseDuration(budgetWord);
	if (budget === undefined) {
		return {
			kind: "invalid",
			message: `Invalid budget "${budgetWord}". Use minutes, hours, or days up to 30d, such as 90m, 4h, or 2d.`,
		};
	}
	return { kind: "on", budget };
}

/** Milliseconds for a duration such as `90m`, `4h`, `1.5d`; undefined when invalid or out of range. */
function parseDuration(text: string): number | undefined {
	const match = /^(\d+(?:\.\d+)?)([mhd])$/.exec(text);
	if (!match) return undefined;
	const ms = Math.round(Number(match[1]) * DURATION_UNITS_MS[match[2]]);
	return ms >= 60_000 && ms <= MAX_BUDGET_MS ? ms : undefined;
}

function describeBudget(budgetMs: number | undefined): string {
	return budgetMs === undefined ? "24h renewed every 12h" : `${formatDuration(budgetMs)} fixed`;
}

function isConfigurationUpdate(item: { type?: unknown }): item is ConfigurationUpdate {
	return item.type === "configuration_update";
}

/**
 * The Codex adapter pins the first recorded effort as `reasoning.effort` and sends a configuration
 * update only where the effort changes. Produce what it would build if the selected level mapped to
 * `disabled`, so that the next request, built from the relabeled replies, starts with the same input.
 */
function withCodexEffort(payload: ResponsesPayload, midConversationEffort: boolean, effortHistory: boolean) {
	if (!midConversationEffort || !effortHistory) {
		// Without earlier replies the current effort is the pinned request effort.
		return { ...payload, reasoning: { ...payload.reasoning, effort: PERSISTENT_EFFORT } };
	}
	const input = [...(payload.input ?? [])];
	const last = input.at(-1);
	const trailing = last !== undefined && isConfigurationUpdate(last) ? last : undefined;
	let effortBefore = payload.reasoning?.effort;
	for (const item of trailing ? input.slice(0, -1) : input) {
		if (isConfigurationUpdate(item)) effortBefore = item.reasoning?.effort;
	}
	if (trailing) input.pop();
	if (effortBefore !== PERSISTENT_EFFORT) input.push(persistentUpdate(trailing));
	return { ...payload, input };
}

/**
 * The OpenAI Responses adapter sends the current effort as a final configuration update when the
 * model takes them, and as `reasoning.effort` otherwise. Earlier updates come from the replies.
 */
function withResponsesEffort(payload: ResponsesPayload) {
	const input = payload.input ?? [];
	const last = input.at(-1);
	if (last !== undefined && isConfigurationUpdate(last)) {
		return { ...payload, input: [...input.slice(0, -1), persistentUpdate(last)] };
	}
	return { ...payload, reasoning: { ...payload.reasoning, effort: PERSISTENT_EFFORT } };
}

function persistentUpdate(update: ConfigurationUpdate | undefined): ConfigurationUpdate {
	return { ...update, type: "configuration_update", reasoning: { ...update?.reasoning, effort: PERSISTENT_EFFORT } };
}

/** Sleep for `durationMs`, ending early when the turn is aborted or new input is queued. */
async function sleepUntilInterrupted(
	durationMs: number,
	signal: AbortSignal | undefined,
	ctx: ExtensionContext,
): Promise<"elapsed" | "input" | "aborted"> {
	const end = Date.now() + durationMs;
	while (Date.now() < end) {
		if (signal?.aborted) return "aborted";
		if (ctx.hasPendingMessages()) return "input";
		await new Promise((resolve) => setTimeout(resolve, Math.min(SLEEP_POLL_MS, end - Date.now())));
	}
	return "elapsed";
}

function formatTime(epochMs: number): string {
	return `${new Date(epochMs).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

function formatDuration(ms: number): string {
	const minutes = Math.max(0, Math.round(ms / 60_000));
	const hours = Math.floor(minutes / 60);
	return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}
