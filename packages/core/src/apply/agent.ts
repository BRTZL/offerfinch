import type { BrowserPage } from "../scrape/browser";
import type {
	AgentAction,
	AgentAnswer,
	AgentControl,
	AgentQuestion,
	AgentStepRequest,
	AgentValue,
	SubmissionAgentModel,
} from "./agent-model";
import type { ApplicationRun, FilledField, Stop } from "./applier";
import { schemaKey } from "./form-schema";
import {
	type FillAction,
	type FillPlan,
	type FormField,
	optionsScript,
	type PlanOptions,
	planFill,
	questionKeyOf,
	systemRole,
	type UnknownQuestion,
	verifyFilled,
} from "./forms";

/**
 * The submission agent (docs/auto-apply-plan.md, "Submission agent"): completes the form page
 * shown now, whatever it asks, and hands back the one control to click. The model looks and
 * decides; this file performs, and holds what the model may never decide:
 *
 * - a field review listed takes its approved value, nothing else;
 * - the model names fields, values and controls by reference and never writes a value;
 * - a required question review never listed is answered only from evidence that checks out
 *   (agent-model.ts `supportedAnswer`), is marked as new in the proof, or goes to the user;
 * - terms, consent, signatures and self-identification are never answered for the user (the
 *   last takes its own "decline" option when it has one);
 * - an optional question review never listed stays empty.
 *
 * It clicks nothing that may send: the claim, the pause switch and the one click stay with the
 * runs that call it (applier.ts, web-form.ts).
 */

/** What the agent did, in order, kept in the proof. Never holds a value. */
export interface AgentLogEntry {
	action: "fill" | "answer" | "next" | "submit" | "stop" | "problem";
	/** The field, the control's text, or what was wrong. */
	detail: string;
}

export interface SubmissionAgent {
	model: SubmissionAgentModel;
	log: AgentLogEntry[];
	/** When the whole run must be done with the model (epoch ms). */
	deadline: number;
}

/** The form page as the agent sees it, lined up with review. */
export interface AgentPage {
	/** The questions shown now, each under the label review listed when it did. */
	fields: FormField[];
	/** Refs of the fields review listed (every field, when the form was never read). */
	reviewed: Set<string>;
	controls: AgentControl[];
	errors: string[];
}

export interface AgentSurface {
	/** Reads the page; a stop when it is a challenge, a wall, elsewhere or gone. */
	look(): Promise<AgentPage | { stop: Stop }>;
	plan: PlanOptions;
	/** Why this control cannot be the page's move, or null when it can. */
	refuseMove(move: AgentMove): Promise<string | null>;
	/** Before the first file is chosen: a stop when it may not leave. */
	beforeUpload(): Promise<Stop | null>;
	/** Puts one value in one control; a stop when the control has no such option. */
	perform(action: FillAction, field: FormField): Promise<Stop | null>;
	filled(field: FormField, action: FillAction, entry: FilledField): void;
}

export type AgentMove = { type: "next" | "submit"; ref: string };

/** The submit step may take 15 minutes; the model's part of it ends well before. */
export const AGENT_TIME_MS = 9 * 60_000;
const CALL_TIME_MS = 3 * 60_000;
const MAX_ROUNDS = 5;

/** Agreeing, certifying or signing is the user's alone. */
const CONSENT =
	/\b(?:agree|consent|certify|sign|signed|acknowledge|attest|declare|confirm that|terms|privacy|gdpr|data protection|personal data|retention|talent pool|signature|sign here|datenschutz|einverstanden|(?:keep|store|retain|process|share) (?:\w+ ){0,3}(?:data|information|details|application|cv|resume))\b/i;

/** The statement may sit in the options or the heading rather than the label. */
const consents = (field: FormField) =>
	CONSENT.test([field.label, field.section ?? "", ...field.options].join("\n"));

/** What an upload's own label must say before the model may put one of our files in it. */
const ASKS_FOR = {
	cv: /\bcv\b|\br[eé]sum[eé]|\bcurriculum vitae|lebenslauf|özgeçmiş/iu,
	cover_letter:
		/\bcover(?:ing)?[ -]?letter|\bmotivation(?:al)? letter|\bletter of motivation|motivationsschreiben|anschreiben|ön yazı/iu,
};
/** Another document, even when the label mentions one of ours ("Portfolio, if not in your CV"). */
const OTHER_DOCUMENT =
	/portfolio|recommendation|reference|transcript|certificate|diploma|zeugnis/i;

/** A required upload that is neither the CV nor a cover letter by its label. */
const otherFile = (field: FormField) =>
	field.kind === "file" && field.required && systemRole(field) === "ignore";

/** Contact details and files a relabelled field may take, by the plain label `planFill` knows. */
const VALUES: {
	id: string;
	name: string;
	label: string;
	kind: "text" | "textarea" | "file";
}[] = [
	{ id: "full_name", name: "Full name", label: "Full name", kind: "text" },
	{ id: "first_name", name: "First name", label: "First name", kind: "text" },
	{ id: "last_name", name: "Last name", label: "Last name", kind: "text" },
	{ id: "email", name: "Email address", label: "Email", kind: "text" },
	{ id: "phone", name: "Phone number", label: "Phone", kind: "text" },
	{
		id: "location",
		name: "Where the candidate lives",
		label: "Location",
		kind: "text",
	},
	{ id: "linkedin", name: "LinkedIn link", label: "LinkedIn", kind: "text" },
	{ id: "github", name: "GitHub link", label: "GitHub", kind: "text" },
	{
		id: "website",
		name: "Personal website link",
		label: "Website",
		kind: "text",
	},
	{
		id: "cover_letter_text",
		name: "Cover letter as text",
		label: "Cover letter",
		kind: "textarea",
	},
	{ id: "cv_file", name: "CV file", label: "CV", kind: "file" },
	{
		id: "cover_letter_file",
		name: "Cover letter file",
		label: "Cover letter",
		kind: "file",
	},
];

/** The values this application has, each as the action that puts it in a field. */
function valuesOf(run: Pick<ApplicationRun, "data">): Map<string, FillAction> {
	const out = new Map<string, FillAction>();
	for (const value of VALUES) {
		const [action] = planFill(
			[
				{
					ref: value.id,
					kind: value.kind,
					label: value.label,
					name: "",
					required: true,
					options: [],
					visible: true,
				},
			],
			run.data,
			{ plainLocation: true },
		).actions;
		if (action) out.set(value.id, action);
	}
	return out;
}

type Origin = "approved" | "matched" | "answered";
interface Planned {
	field: FormField;
	action: FillAction;
	origin: Origin;
	source?: string;
}

/** A stable key per control: `schemaKey`, numbered where two controls share one. */
function keysOf(fields: FormField[]): Map<string, string> {
	const seen = new Map<string, number>();
	const keys = new Map<string, string>();
	for (const field of fields) {
		const key = schemaKey(field);
		const n = (seen.get(key) ?? 0) + 1;
		seen.set(key, n);
		keys.set(field.ref, n === 1 ? key : `${key}#${n}`);
	}
	return keys;
}

const isEmpty = (field: FormField) => (field.current ?? []).length === 0;
const nameOf = (field: FormField) => field.label || field.name;

/**
 * What approved data says about one field: the action it takes, or that it is open. A question
 * review never listed takes an approved answer only to that very question: "3 years" and "5
 * years" are near-identical wordings and different questions.
 */
function decide(
	field: FormField,
	reviewed: boolean,
	run: Pick<ApplicationRun, "data">,
	options: PlanOptions,
): { planned: Planned } | { open: UnknownQuestion } | null {
	const open = {
		label: nameOf(field),
		required: true,
		kind: field.kind,
		options: field.options,
	};
	if (otherFile(field)) return { open };
	const answers = reviewed
		? run.data.answers
		: run.data.answers.filter(
				(a) => questionKeyOf(a.question) === questionKeyOf(field.label),
			);
	const plan = planFill([field], { ...run.data, answers }, options);
	const [action] = plan.actions;
	const [unknown] = plan.unknown;
	if (unknown) return { open: unknown };
	if (!action) return null;
	// Review never listed it and the form does not need it: at most emptied.
	if (!reviewed && !field.required && action.kind !== "clear") return null;
	// A name asked for under a statement or "Signature" signs it: only the user's own answer goes in.
	if (
		!reviewed &&
		(action.kind === "fill" || action.kind === "location") &&
		consents(field)
	) {
		const [own] = answers;
		if (!own) return { open };
		action.value = own.answer;
	}
	return {
		planned: { field, action, origin: reviewed ? "approved" : "matched" },
	};
}

/** The approved value `action` holds, aimed at another field; null when the field cannot take it. */
function aimed(action: FillAction, field: FormField): FillAction | null {
	const text = field.kind === "text" || field.kind === "textarea";
	if (action.kind === "file") {
		if (
			field.kind !== "file" ||
			!ASKS_FOR[action.file].test(field.label) ||
			OTHER_DOCUMENT.test(field.label)
		)
			return null;
	} else if (!text) return null;
	return { ...action, ref: field.ref, label: field.label };
}

/** Only the user can answer it, whatever the profile says. */
function forUserOnly(field: FormField): boolean {
	return (
		field.kind === "file" ||
		systemRole(field) !== null ||
		(field.kind === "checkbox" && field.options.length <= 1) ||
		consents(field)
	);
}

/** What went into a control, as the proof shows it. */
function shown(action: FillAction, run: Pick<ApplicationRun, "files">): string {
	switch (action.kind) {
		case "file":
			return action.file === "cv"
				? run.files.cv.name
				: (run.files.coverLetter?.name ?? "");
		case "choose":
			return action.values.join("; ");
		case "clear":
			return "(left blank)";
		default:
			return action.value;
	}
}

const failed = (message: string): Stop => ({ kind: "error", message });

export async function completePage(
	page: BrowserPage,
	run: ApplicationRun & { agent: SubmissionAgent },
	surface: AgentSurface,
): Promise<{ ok: true; move: AgentMove } | { ok: false; stop: Stop }> {
	const session = new PageSession(page, run, surface);
	return session.complete();
}

class PageSession {
	/** What each control was filled with, by its stable key. */
	private readonly done = new Map<string, Planned>();
	private readonly recorded = new Map<string, FilledField>();
	private readonly values: Map<string, FillAction>;
	/** Every value typed on this page, kept when the control loses it: see `hide`. */
	private readonly typed = new Set<string>();
	private uploadsCleared = false;
	private reviewed = new Set<string>();
	private problems: string[] = [];

	constructor(
		private readonly page: BrowserPage,
		private readonly run: ApplicationRun & { agent: SubmissionAgent },
		private readonly surface: AgentSurface,
	) {
		this.values = valuesOf(run);
	}

	private log(action: AgentLogEntry["action"], detail: string) {
		this.run.agent.log.push({ action, detail: detail.slice(0, 300) });
	}

	/** A model call, given up at its own limit or the run's. */
	private async ask<T>(call: () => Promise<T>): Promise<T> {
		const left = this.run.agent.deadline - Date.now();
		if (left <= 0) throw new Error("the time for this application is used up");
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				call(),
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new Error("the AI model took too long")),
						Math.min(left, CALL_TIME_MS),
					);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}

	private moveRefused = false;

	async complete(): Promise<
		{ ok: true; move: AgentMove } | { ok: false; stop: Stop }
	> {
		let seen = await this.surface.look();
		for (let round = 1; round <= MAX_ROUNDS; round++) {
			if ("stop" in seen) return this.halt(seen.stop);
			const done = await this.round(seen);
			if ("stop" in done) return this.halt(done.stop);
			seen = done.seen;
			const move = await this.moveOn(seen, done.actions);
			if (move) return { ok: true, move };
			for (const problem of this.problems) this.log("problem", problem);
			// Nothing was left to do and the page still objects: another look changes nothing.
			if (!done.changed && round > 1) break;
		}
		return this.halt(
			this.moveRefused
				? { kind: "unrecognized_page", message: this.problems.join(" ") }
				: {
						kind: "validation",
						message: `The form could not be completed: ${this.problems.join(" ")}`,
					},
		);
	}

	/** What the model says to do on the page, or the stop it or its failure means. */
	private async step(
		seen: AgentPage,
	): Promise<{ actions: AgentAction[] } | { stop: Stop }> {
		let actions: AgentAction[];
		try {
			const view = this.view(seen, this.problems);
			actions = await this.ask(() => this.run.agent.model.step(view));
		} catch (error) {
			return { stop: failed(`The AI agent could not go on: ${said(error)}.`) };
		}
		const halted = actions.find((a) => a.type === "stop");
		if (halted?.type !== "stop") return { actions };
		return {
			stop: {
				kind: "unrecognized_page",
				message: `The AI agent could not complete the form: ${halted.reason || "no reason given"}.`,
			},
		};
	}

	/** One round: ask, fill, and read the page back into `problems`. */
	private async round(
		seen: AgentPage,
	): Promise<
		| { seen: AgentPage; actions: AgentAction[]; changed: boolean }
		| { stop: Stop }
	> {
		const step = await this.step(seen);
		if ("stop" in step) return step;
		const planned = await this.plan(seen, step.actions);
		if ("stop" in planned) return planned;
		for (const item of planned.todo) {
			const stop = await this.put(item);
			if (stop) return { stop };
		}
		const after = await this.surface.look();
		if ("stop" in after) return after;
		this.problems = [];
		this.check(after);
		return {
			seen: after,
			actions: step.actions,
			changed: planned.todo.length > 0,
		};
	}

	/** The control to click once the page is complete; null, with the reason, when it is not. */
	private async moveOn(
		seen: AgentPage,
		actions: AgentAction[],
	): Promise<AgentMove | null> {
		this.moveRefused = false;
		if (this.problems.length > 0) return null;
		const move = actions.find(
			(a): a is AgentMove => a.type === "next" || a.type === "submit",
		);
		const refused = move
			? await this.surface.refuseMove(move)
			: "The AI agent chose no control to go on.";
		if (!move || refused) {
			this.problems.push(refused ?? "");
			this.moveRefused = true;
			return null;
		}
		const control = seen.controls.find((c) => c.ref === move.ref);
		this.log(move.type, control?.text ?? "");
		return move;
	}

	private halt(stop: Stop): { ok: false; stop: Stop } {
		this.log("stop", this.hide(stop.message));
		return { ok: false, stop };
	}

	private decisions(seen: AgentPage) {
		return seen.fields.map((field) => ({
			field,
			choice: decide(
				field,
				seen.reviewed.has(field.ref),
				this.run,
				this.surface.plan,
			),
		}));
	}

	private view(seen: AgentPage, problems: string[]): AgentStepRequest {
		const keys = keysOf(seen.fields);
		return {
			fields: this.decisions(seen).map(({ field, choice }) => ({
				ref: field.ref,
				kind: field.kind,
				label: nameOf(field),
				section: field.section ?? "",
				required: field.required,
				options: field.options,
				filled: !isEmpty(field),
				approved:
					this.done.has(keys.get(field.ref) ?? "") ||
					(choice !== null && "planned" in choice),
			})),
			values: VALUES.filter((v) => this.values.has(v.id)).map(
				({ id, name }): AgentValue => ({ id, name }),
			),
			controls: seen.controls,
			errors: seen.errors.map((e) => this.hide(e)),
			problems,
		};
	}

	/** The page's own words without the values typed in it: errors may repeat them. */
	private hide(text: string): string {
		let out = text;
		// Longest first, so a short value never breaks up a longer one that holds it.
		const values = [...this.typed].sort((a, b) => b.length - a.length);
		for (const value of values) {
			const exact = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			// "3" is hidden as a word of its own, not inside "2023".
			const pattern =
				value.length > 2
					? exact
					: `(?<![\\p{L}\\p{N}])${exact}(?![\\p{L}\\p{N}])`;
			out = out.replace(new RegExp(pattern, "giu"), "(your value)");
		}
		return out;
	}

	/**
	 * Only a question review never listed is the model's to answer. One with an approved answer
	 * that no longer fits (its options changed), or one review listed, goes back to the user.
	 */
	private settled(field: FormField, question: UnknownQuestion): boolean {
		return (
			question.answered !== undefined ||
			(this.run.schema !== undefined && this.reviewed.has(field.ref))
		);
	}

	/** A combobox made of a button that would submit its form: opening it could send. */
	private async sendsOnClick(field: FormField): Promise<boolean> {
		if (field.kind !== "combobox") return false;
		return this.page
			.evaluate<boolean>(
				`(() => { const el = document.querySelector('[data-jp="${field.ref}"]'); return !el || (/^(BUTTON|INPUT)$/.test(el.tagName) && /^(submit|image)$/.test(el.type) && !!el.form); })()`,
			)
			.catch(() => true);
	}

	/**
	 * Everything to put in the page now: approved values not in yet, the listed values the model
	 * gave relabelled fields, and answers to the questions still open. A stop when a question
	 * stays open: the user is asked, with nothing more typed.
	 */
	private async plan(
		seen: AgentPage,
		actions: AgentAction[],
	): Promise<{ todo: Planned[] } | { stop: Stop }> {
		const keys = keysOf(seen.fields);
		this.keys = keys;
		this.reviewed = seen.reviewed;
		const todo: Planned[] = [];
		const open: { field: FormField; question: UnknownQuestion }[] = [];
		for (const { field, choice } of this.decisions(seen)) {
			if (!choice || this.done.has(keys.get(field.ref) ?? "")) continue;
			if ("planned" in choice) {
				todo.push(choice.planned);
				continue;
			}
			const pair = actions.find(
				(a): a is Extract<AgentAction, { type: "fill" }> =>
					a.type === "fill" && a.ref === field.ref,
			);
			const paired = pair && this.pair(seen, field, pair.value);
			if (paired) todo.push(paired);
			else if (otherFile(field))
				return {
					stop: {
						kind: "validation",
						message: `The form requires a file this application does not have: "${nameOf(field)}".`,
					},
				};
			else open.push({ field, question: choice.open });
		}
		if (open.length > 0) {
			const answered = await this.answer(open);
			if ("stop" in answered) return answered;
			todo.push(...answered.todo);
		}
		// The page sets the phone's country from the number: expected only with the number typed.
		const phone = [...todo, ...this.done.values()].some(
			(p) => p.action.kind === "fill" && systemRole(p.field) === "phone",
		);
		const kept = todo.filter((p) => p.action.kind !== "expect" || phone);
		// Files last: boards upload on selection, so the rest must be known to be fillable.
		return {
			todo: [
				...kept.filter((p) => p.action.kind !== "file"),
				...kept.filter((p) => p.action.kind === "file"),
			],
		};
	}

	/** A listed value for a relabelled field; null when the field may not take it. */
	private pair(seen: AgentPage, field: FormField, id: string): Planned | null {
		const value = this.values.get(id);
		const action =
			value && !seen.reviewed.has(field.ref) && !consents(field)
				? aimed(value, field)
				: null;
		if (!action) {
			this.log("problem", `"${nameOf(field)}" cannot take ${id}.`);
			return null;
		}
		return { field, action, origin: "matched" };
	}

	/** Answers open questions from the evidence; the ones nothing settles stop the run. */
	private async answer(
		open: { field: FormField; question: UnknownQuestion }[],
	): Promise<{ todo: Planned[] } | { stop: Stop }> {
		const askable: AgentQuestion[] = [];
		for (const { field, question } of open) {
			if (this.settled(field, question)) continue;
			if (field.kind === "combobox" && question.options.length === 0) {
				if (await this.sendsOnClick(field)) continue;
				question.options = await this.comboOptions(field);
			}
			if (!forUserOnly({ ...field, options: question.options }) && field.label)
				askable.push({
					ref: field.ref,
					label: field.label,
					kind: field.kind,
					options: question.options,
				});
		}
		let answers: AgentAnswer[] = [];
		if (askable.length > 0)
			try {
				answers = await this.ask(() => this.run.agent.model.answers(askable));
			} catch (error) {
				return {
					stop: failed(`The AI agent could not go on: ${said(error)}.`),
				};
			}
		const todo: Planned[] = [];
		const left: UnknownQuestion[] = [];
		for (const { field, question } of open) {
			const found = answers.find((a) => a.ref === field.ref);
			const [action] = found
				? planFill(
						[{ ...field, options: question.options }],
						{
							...this.run.data,
							answers: [{ question: field.label, answer: found.answer }],
						},
						this.surface.plan,
					).actions
				: [];
			if (!found || !action || action.kind === "clear") {
				left.push(question);
				continue;
			}
			this.log("answer", `${field.label} (from ${found.source})`);
			this.page.guardValues?.([found.answer]);
			todo.push({ field, action, origin: "answered", source: found.source });
		}
		if (left.length === 0) return { todo };
		return {
			stop: {
				kind: "unknown_questions",
				message: `${left.length} required question(s) have no approved answer: ${left.map((q) => `"${q.label}"`).join(", ")}.`,
				questions: left,
			},
		};
	}

	/** A combobox lists its options only when open. */
	private async comboOptions(field: FormField): Promise<string[]> {
		const at = `[data-jp="${field.ref}"]`;
		await this.page.click(at).catch(() => {});
		await this.page.waitForTimeout(300);
		const options = await this.page
			.evaluate<string[]>(optionsScript(field.ref))
			.catch(() => []);
		await this.page.press(at, "Escape").catch(() => {});
		return options.slice(0, 30);
	}

	/** Puts one value in its control and records it. */
	private async put(item: Planned): Promise<Stop | null> {
		const { field, action, origin, source } = item;
		const value = shown(action, this.run);
		const entry: FilledField = {
			label: nameOf(field),
			value,
			...(origin === "approved" || action.kind === "clear"
				? {}
				: { added: origin }),
			...(source ? { source } : {}),
		};
		// A dry run's network is closed: a location lookup has no suggestions to pick from.
		if (action.kind === "location" && this.run.lookupsOffline) {
			this.done.set(this.keyOf(field), {
				...item,
				action: {
					ref: field.ref,
					label: field.label,
					kind: "clear",
					control: "text",
				},
			});
			this.surface.filled(field, action, {
				...entry,
				value: `${value} (not chosen: the suggestions need the network)`,
			});
			return null;
		}
		if (action.kind === "file" && !this.uploadsCleared) {
			const refused = await this.surface.beforeUpload();
			if (refused) return refused;
			this.uploadsCleared = true;
		}
		if (action.kind === "combobox" && (await this.sendsOnClick(field)))
			return {
				kind: "unrecognized_page",
				message: `Opening the list "${nameOf(field)}" could send the form; it was not clicked.`,
			};
		// A list is searched by typing in it.
		if (
			action.kind === "fill" ||
			action.kind === "location" ||
			action.kind === "combobox"
		)
			if (action.value.trim()) this.typed.add(action.value.trim());
		const stop = await this.surface.perform(action, field);
		if (stop) return stop;
		const key = this.keyOf(field);
		this.done.set(key, item);
		const before = this.recorded.get(key);
		// Filled again: one line in the proof, with what the control holds now.
		if (before) Object.assign(before, entry);
		else {
			this.recorded.set(key, entry);
			this.log("fill", nameOf(field));
			this.surface.filled(field, action, entry);
		}
		return null;
	}

	/** The keys of the page `plan` worked on, so a control is recorded under the same one. */
	private keys = new Map<string, string>();
	private keyOf(field: FormField): string {
		return this.keys.get(field.ref) ?? schemaKey(field);
	}

	/**
	 * Reads the page back: every control holds its value or nothing, no error is shown, and no
	 * question is left. What is wrong goes to the next round; a control that lost its value is
	 * filled again.
	 */
	private check(seen: AgentPage): void {
		const keys = keysOf(seen.fields);
		const actions: FillAction[] = [];
		for (const field of seen.fields) {
			const done = this.done.get(keys.get(field.ref) ?? "");
			if (done)
				actions.push({ ...done.action, ref: field.ref, label: field.label });
		}
		const plan: FillPlan = { actions, unknown: [], blank: [] };
		for (const { field, choice } of this.decisions(seen)) {
			const key = keys.get(field.ref) ?? "";
			const done = this.done.has(key);
			// A question that appeared while filling: the next round takes it.
			if (choice && !done) {
				if ("open" in choice || choice.planned.action.kind !== "expect")
					this.problems.push(`"${nameOf(field)}" still needs a value.`);
				continue;
			}
			const wrong = verifyFilled(
				{ ...plan, actions: actions.filter((a) => a.ref === field.ref) },
				[field],
				[field],
			);
			if (wrong.length === 0) continue;
			this.done.delete(key);
			// Without what it holds: this goes to the model that reads the page, and to the log.
			this.problems.push(
				`"${nameOf(field)}" does not hold the value put in it.`,
			);
		}
		for (const error of seen.errors)
			this.problems.push(`The form shows an error: ${this.hide(error)}`);
	}
}

const said = (error: unknown) =>
	(error instanceof Error ? error.message : String(error)).replace(/\.$/, "");
