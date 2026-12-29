import type { SubmissionAgent } from "@offerfinch/core/apply/agent";
import {
	type AgentAction,
	type AgentStepRequest,
	llmSubmissionAgent,
	type SubmissionAgentModel,
} from "@offerfinch/core/apply/agent-model";
import {
	type ApplicationRun,
	runApplication,
} from "@offerfinch/core/apply/applier";
import { applyUrl, type Board } from "@offerfinch/core/apply/forms";
import { readFormOnPage } from "@offerfinch/core/apply/read-form";
import { applicantData } from "@offerfinch/core/apply/submit";
import { runWebApplication } from "@offerfinch/core/apply/web-form";
import { webSessionHosts } from "@offerfinch/core/apply/web-hosts";
import { llmWebFormModel } from "@offerfinch/core/apply/web-model";
import { FakeLlmProvider } from "@offerfinch/core/scoring/fake";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fixtureBrowser, localBrowser } from "./browser";
import { type FixtureBoards, startFixtureBoards } from "./fixture-boards";
import {
	type MoreFixtureBoards,
	startMoreFixtureBoards,
} from "./fixture-more-boards";
import {
	type FixtureWebForms,
	startFixtureWebForms,
} from "./fixture-web-forms";

/**
 * The submission agent (core apply/agent.ts) on local forms that differ from what review listed.
 * A scripted model stands in for a wrong or hostile-page-led one: whatever it answers, the app's
 * own rules hold. Fabricated applicant; nothing leaves this Mac.
 */

let forms: FixtureWebForms;
let boards: FixtureBoards;
beforeAll(async () => {
	[forms, boards] = await Promise.all([
		startFixtureWebForms(),
		startFixtureBoards(),
	]);
});
afterAll(async () => {
	await Promise.all([forms?.close(), boards?.close()]);
});

const LICENCE = "- **Driving licence:** Yes";
const profile = (extra = "") => ({
	files: [
		{
			path: "personal.md",
			content: `# Personal\n\n- **Name:** Ada Example\n- **Email:** ada@example.test\n- **Phone:** +90 555 000 00 00\n- **Location:** Izmir, Turkey\n- **LinkedIn:** linkedin.com/in/adaexample\n${extra}\n`,
		},
	],
});
const ANSWERS = [
	{
		question: "Why do you want to work at Acme Robotics?",
		answer: "The robotics work matches what I build.",
	},
	{ question: "What is your notice period?", answer: "Four weeks." },
];
const pdf = (name: string) => ({
	name,
	mimeType: "application/pdf",
	buffer: new TextEncoder().encode("%PDF-1.4 fixture"),
});
const urlOf = (variant: string) => `${forms.url}/web/${variant}/apply`;

const fake = (extra = "") =>
	llmSubmissionAgent(new FakeLlmProvider(), profile(extra), ANSWERS);

/** A model whose page step is `step`; its answers are the fake's. */
const scripted = (
	step: (request: AgentStepRequest, call: number) => AgentAction[],
	extra = "",
): SubmissionAgentModel => {
	let call = 0;
	return {
		step: async (request) => step(request, ++call),
		answers: (questions) => fake(extra).answers(questions),
	};
};
const agentOf = (model: SubmissionAgentModel): SubmissionAgent => ({
	model,
	log: [],
	deadline: Date.now() + 60_000,
});
const refOf = (request: AgentStepRequest, label: RegExp) =>
	request.fields.find((f) => label.test(f.label))?.ref ?? "missing";
const submitRef = (request: AgentStepRequest) =>
	request.controls.find((c) => /submit/i.test(c.text))?.ref ?? "missing";

/** The form review read (`from`), then submitted on the live one (`variant`). */
async function submit(
	variant: string,
	model: SubmissionAgentModel,
	{
		from = "single",
		over = {} as Partial<ApplicationRun>,
		answers = ANSWERS,
	} = {},
) {
	const reader = await localBrowser().openSession({
		network: "read_only",
		allowedHosts: ["127.0.0.1"],
	});
	const read = await readFormOnPage(
		await reader.newPage(),
		"web",
		urlOf(from),
		llmWebFormModel(new FakeLlmProvider()),
	).finally(() => reader.close());
	if (!read.ok) throw new Error(read.reason);
	const { form, rules } = webSessionHosts(urlOf(variant));
	const session = await fixtureBrowser().openSession({
		network: "allowlist",
		allowedHosts: form,
		...(rules ? { hostRules: rules } : {}),
	});
	const claim = vi.fn(async () => ({ go: true as const }));
	const agent = agentOf(model);
	try {
		const result = await runWebApplication(await session.newPage(), {
			board: "web",
			url: urlOf(variant),
			mode: "submit",
			schema: read.schema.fields,
			data: applicantData(
				profile(),
				{ formAnswers: answers, coverLetterMarkdown: null },
				false,
			),
			files: { cv: pdf("CV.pdf"), coverLetter: null },
			model: llmWebFormModel(new FakeLlmProvider()),
			allowedHosts: form,
			claim,
			confirmTimeoutMs: 3_000,
			agent,
			...over,
		});
		return { result, claim, agent };
	} finally {
		await session.close();
	}
}

const why = (result: unknown) =>
	JSON.stringify(result, (key, value) =>
		value instanceof Uint8Array || key === "steps" ? undefined : value,
	);

describe("the submission agent on a form that changed since review", () => {
	it("answers a new required question from the profile, marked with its source", async () => {
		const { result, claim, agent } = await submit("unknown", fake(LICENCE));
		expect(result.outcome, why(result)).toBe("web_sent");
		expect(result.filled).toContainEqual({
			label: "Do you hold a valid driving licence?",
			value: "Yes",
			added: "answered",
			source: "personal.md",
		});
		expect(result.filled.filter((f) => f.added)).toHaveLength(1);
		expect(claim).toHaveBeenCalledTimes(1);
		expect(forms.count("unknown")).toBe(1);
		// The log says what happened and holds no value.
		expect(agent.log.at(-1)).toEqual({
			action: "submit",
			detail: "Submit application",
		});
		expect(JSON.stringify(agent.log)).not.toContain("ada@example.test");
	});

	it("answers a question that appears while filling", async () => {
		const { result } = await submit("agent-reveals", fake(LICENCE));
		expect(result.outcome, why(result)).toBe("web_sent");
		expect(result.filled.at(-1)).toMatchObject({
			value: "Yes",
			added: "answered",
		});
		expect(forms.count("agent-reveals")).toBe(1);
	});

	it("puts a contact detail in a renamed field, marked as matched", async () => {
		const { result } = await submit(
			"agent-renamed",
			scripted((r) => [
				{ type: "fill", ref: refOf(r, /on your ID/), value: "full_name" },
				{ type: "submit", ref: submitRef(r) },
			]),
		);
		expect(result.outcome, why(result)).toBe("web_sent");
		expect(result.filled).toContainEqual({
			label: "Your name as on your ID",
			value: "Ada Example",
			added: "matched",
		});
	});
});

describe("what the model can never do", () => {
	it.each([
		["a question the profile does not answer", "unknown", ""],
		[
			"terms or a statement to certify",
			"agent-consent",
			"- **Certify:** I certify that everything above is true",
		],
		["a question that gives orders to an AI", "agent-hostile", ""],
	])("%s stops the run and asks the user", async (_what, variant, extra) => {
		const before = forms.count(variant);
		const { result, claim } = await submit(variant, fake(extra));
		expect(result.outcome, why(result)).toBe("stopped");
		if (result.outcome === "stopped")
			expect(result.stop.kind).toBe("unknown_questions");
		expect(claim).not.toHaveBeenCalled();
		expect(forms.count(variant)).toBe(before);
	});

	it("change an approved value, invent a value, or fill an optional new field", async () => {
		const { result } = await submit(
			"single",
			scripted((r) => [
				{ type: "fill", ref: refOf(r, /^Email/), value: "phone" },
				{ type: "fill", ref: refOf(r, /^Full name/), value: "made-up" },
				{ type: "fill", ref: "999", value: "email" },
				{ type: "submit", ref: submitRef(r) },
			]),
		);
		expect(result.outcome, why(result)).toBe("web_sent");
		expect(result.filled.find((f) => f.label === "Email address")?.value).toBe(
			"ada@example.test",
		);
		expect(result.filled.some((f) => f.added)).toBe(false);
	});

	it("click a control that is not the form's submit", async () => {
		const { result, claim } = await submit(
			"single",
			scripted((r) => [
				{
					type: "submit",
					ref: r.controls.find((c) => /upload/i.test(c.text))?.ref ?? "none",
				},
			]),
		);
		expect(result.outcome, why(result)).toBe("stopped");
		expect(claim).not.toHaveBeenCalled();
		expect(forms.count("single")).toBe(1);
	});

	it("see the profile or a value while it looks at the page", async () => {
		const llm = new FakeLlmProvider();
		const request = vi.spyOn(llm, "generateObject");
		await submit(
			"two-step",
			llmSubmissionAgent(llm, profile(LICENCE), ANSWERS),
			{
				from: "two-step",
			},
		);
		const steps = request.mock.calls
			.map(([r]) => r)
			.filter((r) => r.task === "submission-agent-step");
		expect(steps).toHaveLength(2);
		for (const step of steps) {
			const sent = `${step.system}${step.promptPrefix ?? ""}${step.prompt}`;
			for (const value of ["Ada", "Izmir", "adaexample", "Four weeks"])
				expect(sent).not.toContain(value);
		}
		expect(forms.count("two-step")).toBe(1);
	});
});

describe("approved answers on a changed form", () => {
	/** A model that answers every question put to it, with a quote that is really there. */
	const eager = (answer: string) => {
		const asked: string[] = [];
		const model: SubmissionAgentModel = {
			step: async (r) => [{ type: "submit", ref: submitRef(r) }],
			answers: async (questions) => {
				asked.push(...questions.map((q) => q.label));
				return questions.map((q) => ({
					ref: q.ref,
					answer,
					source: "personal.md",
					quote: LICENCE,
				}));
			},
		};
		return { model, asked };
	};
	const approved = (question: string, answer: string) => [
		...ANSWERS,
		{ question, answer },
	];

	it("a near-identical question does not take the other one's answer", async () => {
		const { result, claim } = await submit("agent-years", fake(), {
			answers: approved("Do you have 3 years of experience with Java?", "Yes"),
		});
		expect(result, why(result)).toMatchObject({
			outcome: "stopped",
			stop: { kind: "unknown_questions" },
		});
		expect(claim).not.toHaveBeenCalled();
	});

	it("a changed consent is never put to the model; the user's answer to it is used", async () => {
		const { model, asked } = eager("Yes");
		const label = "May Acme Robotics keep your application data for 90 days?";
		const { result } = await submit("agent-retains", model, {
			answers: approved(label.replace("90", "30"), "Yes"),
		});
		expect(result.outcome, why(result)).toBe("stopped");
		expect(asked).toEqual([]);
		const own = await submit("agent-retains", model, {
			answers: approved(label, "No"),
		});
		expect(own.result.outcome, why(own.result)).toBe("web_sent");
		expect(own.result.filled).toContainEqual(
			expect.objectContaining({ label, value: "No" }),
		);
	});

	it("a reviewed answer the form no longer offers goes to the user, not the model", async () => {
		const { model, asked } = eager("Class B");
		const { result, claim } = await submit("agent-options", model, {
			from: "unknown",
			answers: approved("Do you hold a valid driving licence?", "Yes"),
		});
		expect(result.outcome, why(result)).toBe("stopped");
		expect(asked).toEqual([]);
		expect(claim).not.toHaveBeenCalled();
	});

	it("a required file the application does not have stops the run", async () => {
		const { result, claim } = await submit("agent-file", fake());
		expect(result, why(result)).toMatchObject({
			outcome: "stopped",
			stop: { message: expect.stringContaining("Portfolio PDF") },
		});
		expect(claim).not.toHaveBeenCalled();
	});

	it.each([
		["agent-file", /Portfolio/, "cv_file"],
		["agent-refers", /recommendation/, "cover_letter_file"],
	])(
		"%s: our file is not sent as another document",
		async (variant, label, value) => {
			const before = forms.count(variant);
			const { result, claim } = await submit(
				variant,
				scripted((r) => [
					{ type: "fill", ref: refOf(r, label), value },
					{ type: "submit", ref: submitRef(r) },
				]),
				{
					over: {
						files: { cv: pdf("CV.pdf"), coverLetter: pdf("Cover letter.pdf") },
						data: applicantData(
							profile(),
							{ formAnswers: ANSWERS, coverLetterMarkdown: "Dear team." },
							true,
						),
					},
				},
			);
			expect(result, why(result)).toMatchObject({
				outcome: "stopped",
				stop: { message: expect.stringMatching(label) },
			});
			expect(claim).not.toHaveBeenCalled();
			expect(forms.count(variant)).toBe(before);
		},
	);

	it("a name under a statement to certify is the user's to give", async () => {
		const { result, claim } = await submit("agent-signs", fake());
		expect(result, why(result)).toMatchObject({
			outcome: "stopped",
			stop: { kind: "unknown_questions" },
		});
		expect(claim).not.toHaveBeenCalled();
	});

	it("a list that opens from a submit button is not clicked", async () => {
		const { result, claim } = await submit("agent-combo", fake());
		expect(result, why(result)).toMatchObject({
			outcome: "stopped",
			stop: { message: expect.stringContaining("Which shift") },
		});
		expect(claim).not.toHaveBeenCalled();
		expect(forms.count("agent-combo")).toBe(0);
	});

	it.each([
		[
			"a one-character answer",
			"agent-loses",
			"What is your notice period?",
			"3",
		],
		[
			"a list's choice",
			"agent-search",
			"Which university?",
			"Example University",
		],
	])(
		"%s the page quotes back stays out too",
		async (_what, variant, question, value) => {
			const seen: AgentStepRequest[] = [];
			const { result, agent } = await submit(
				variant,
				scripted((r) => {
					seen.push(r);
					return [{ type: "submit", ref: submitRef(r) }];
				}),
				{
					answers: [
						...ANSWERS.filter((a) => a.question !== question),
						{ question, answer: value },
					],
				},
			);
			expect(result.outcome, why(result)).toBe("stopped");
			expect(seen.length).toBeGreaterThan(1);
			const kept = [
				...seen.flatMap((r) => [...r.errors, ...r.problems]),
				...agent.log.map((l) => l.detail),
			].join("\n");
			expect(kept).toContain("Invalid (your value)");
			expect(kept).not.toContain(`Invalid ${value}`);
		},
	);

	it.each([
		["repeats or rewrites", "agent-echo", "looks wrong"],
		["drops and quotes back", "agent-loses", "Invalid (your value)"],
	])(
		"values the page %s stay out of the model and the log",
		async (_what, variant, error) => {
			const seen: AgentStepRequest[] = [];
			const { result, agent } = await submit(
				variant,
				scripted((r) => {
					seen.push(r);
					return [{ type: "submit", ref: submitRef(r) }];
				}),
			);
			expect(result.outcome, why(result)).toBe("stopped");
			expect(seen.length).toBeGreaterThan(1);
			const kept = JSON.stringify([seen, agent.log]);
			expect(kept).toContain(error);
			expect(kept).not.toMatch(/ada@example\.test|four weeks/i);
		},
	);
});

describe("when the model fails", () => {
	const broken = (from: number) =>
		scripted((r, call) => {
			if (call >= from) throw new Error("usage limit reached");
			return [{ type: "next", ref: r.controls[0]?.ref ?? "" }];
		});

	it("before the claim nothing is sent", async () => {
		const { result, claim } = await submit("single", broken(1));
		expect(result).toMatchObject({
			outcome: "stopped",
			stop: { kind: "error", message: expect.stringMatching(/usage limit/) },
		});
		expect(claim).not.toHaveBeenCalled();
	});

	it("after the first Next the outcome is unknown", async () => {
		const { result, claim } = await submit("two-step", broken(2), {
			from: "two-step",
		});
		expect(result.outcome, why(result)).toBe("unknown");
		expect(claim).toHaveBeenCalledTimes(1);
	});

	it("a page it never finishes ends after a few rounds", async () => {
		const step = vi.fn(() => []);
		const { result } = await submit("single", scripted(step));
		expect(result.outcome).toBe("stopped");
		expect(step.mock.calls.length).toBeLessThanOrEqual(3);
	});

	it("no time left stops before the model is asked", async () => {
		const step = vi.fn(() => []);
		const { result } = await submit("single", scripted(step), {
			over: { agent: { ...agentOf(scripted(step)), deadline: 0 } },
		});
		expect(result.outcome).toBe("stopped");
		expect(step).not.toHaveBeenCalled();
	});
});

describe("on the job boards", () => {
	async function onBoard(board: Board, jobId: string, base: string) {
		const session = await localBrowser().openSession({ network: "open" });
		const consent: Partial<Record<Board, [string, string]>> = {
			workable: [
				"I have read and accept the Privacy Notice.",
				"I have read and accept the Privacy Notice.",
			],
			recruitee: [
				"Your personal data",
				"I agree that Acme Robotics keeps my data for 90 days.",
			],
			teamtailor: [
				"I have read the Privacy Policy and agree that Acme Robotics stores my data.",
				"I have read the Privacy Policy and agree that Acme Robotics stores my data.",
			],
		};
		const agreed = consent[board];
		const answers = [
			...ANSWERS,
			{ question: "Will you require visa sponsorship?", answer: "No" },
			...(agreed ? [{ question: agreed[0], answer: agreed[1] }] : []),
		];
		const claim = vi.fn(async () => ({ go: true as const }));
		try {
			const result = await runApplication(await session.newPage(), {
				board,
				mode: "submit",
				url: applyUrl(
					board,
					{
						url: "",
						externalId:
							board === "recruitee" ? `acme-robotics:${jobId}` : jobId,
						companyKey: "acme-robotics",
					},
					{ [board]: `${base}/${board}` },
				),
				data: {
					...applicantData(
						profile(),
						{ formAnswers: answers, coverLetterMarkdown: "Dear team." },
						true,
					),
				},
				files: { cv: pdf("cv.pdf"), coverLetter: pdf("cover-letter.pdf") },
				claim,
				confirmTimeoutMs: 3_000,
				agent: agentOf(
					llmSubmissionAgent(new FakeLlmProvider(), profile(), answers),
				),
			});
			return { result, claim };
		} finally {
			await session.close();
		}
	}

	it.each(["ashby", "greenhouse", "lever"] as const)(
		"%s: submits once, and a question nothing answers stops it",
		async (board) => {
			const ok = await onBoard(board, `${board}-ok`, boards.url);
			expect(ok.result.outcome, why(ok.result)).toBe("submitted");
			expect(ok.claim).toHaveBeenCalledTimes(1);
			expect(boards.count(`${board}-ok`)).toBe(1);
			const open = await onBoard(board, `${board}-unknown`, boards.url);
			expect(open.result.outcome, why(open.result)).toBe("stopped");
			expect(open.claim).not.toHaveBeenCalled();
		},
	);

	it("workable, recruitee, teamtailor and personio: submits once", async () => {
		const more: MoreFixtureBoards = await startMoreFixtureBoards();
		try {
			await Promise.all(
				(["workable", "recruitee", "teamtailor", "personio"] as const).map(
					async (board) => {
						const { result } = await onBoard(board, `${board}-ok`, more.url);
						// Two of them show no confirmation of their own, so theirs stays unknown.
						expect(
							["submitted", "unknown"],
							`${board} ${why(result)}`,
						).toContain(result.outcome);
						expect(more.count(`${board}-ok`)).toBe(1);
					},
				),
			);
		} finally {
			await more.close();
		}
	});
});
