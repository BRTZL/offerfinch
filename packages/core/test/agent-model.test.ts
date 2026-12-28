import {
	type AgentAnswer,
	APPROVED_ANSWERS,
	fitAnswer,
	llmSubmissionAgent,
	supportedAnswer,
} from "@offerfinch/core/apply/agent-model";
import type { LlmProvider } from "@offerfinch/core/scoring/llm";
import { describe, expect, it } from "vitest";

const PROFILE = {
	files: [
		{
			path: "personal.md",
			content:
				"# Personal\n\n- **Name:** Ada Example\n- **Email:** ada@example.test\n- **Phone:** +90 555 000 00 00\n- **Driving licence:** Yes, category B\n",
		},
	],
};
const APPROVED = [{ question: "Notice period?", answer: "Four weeks." }];
const LABEL = { label: "Do you drive?", options: [] as string[] };
const answer = (over: Partial<AgentAnswer>): AgentAnswer => ({
	ref: "1",
	answer: "Yes, category B.",
	source: "personal.md",
	quote: "Driving licence: Yes, category B",
	...over,
});
const ok = (over: Partial<AgentAnswer>) =>
	supportedAnswer(answer(over), LABEL, PROFILE, APPROVED);

describe("an answer review never listed", () => {
	it("stands on a quote from the profile or an approved answer", () => {
		expect(ok({ quote: "- **Driving licence:** Yes, category B" })).toBe(true);
		expect(
			ok({
				answer: "Four weeks.",
				source: APPROVED_ANSWERS,
				quote: "Four weeks",
			}),
		).toBe(true);
	});

	it.each([
		["an invented quote", { quote: "Driving licence: No" }],
		["a file that is not there", { source: "other.md" }],
		[
			"the approved question's own words",
			{ source: APPROVED_ANSWERS, quote: "Notice period?" },
		],
		["an empty approved quote", { source: APPROVED_ANSWERS, quote: " " }],
		[
			"a number nothing holds",
			{
				quote: "- **Driving licence:** Yes, category B",
				answer: "Yes, for 12 years.",
			},
		],
		[
			"a contact detail",
			{
				quote: "- **Driving licence:** Yes, category B",
				answer: "Write to ada@example.test",
			},
		],
		[
			"a redaction stand-in",
			{ quote: "- **Driving licence:** Yes, category B", answer: "[email]" },
		],
		[
			"a long copy",
			{
				quote: "- **Driving licence:** Yes, category B",
				answer: "yes ".repeat(200),
			},
		],
	])("is dropped with %s", (_why, over) => {
		expect(ok(over)).toBe(false);
	});

	it("does not carry an approved answer over to an almost identical question", () => {
		const approved = [
			{
				question: "Do you have 3 years of experience with Java?",
				answer: "Yes",
			},
		];
		const from = (label: string) =>
			supportedAnswer(
				answer({
					answer: "Yes",
					source: APPROVED_ANSWERS,
					quote: "experience with Java? Yes",
				}),
				{ label, options: ["Yes", "No"] },
				PROFILE,
				approved,
			);
		expect(from("Do you have 5 years of experience with Java?")).toBe(false);
		expect(from("Have you used Java at work?")).toBe(true);
	});

	it("takes the page's own options only", () => {
		const choice = { kind: "select" as const, options: ["Yes", "No"] };
		expect(fitAnswer(choice, "yes")).toBe("Yes");
		expect(fitAnswer(choice, "Maybe")).toBeNull();
		const many = { kind: "checkbox" as const, options: ["Go", "Rust"] };
		expect(fitAnswer(many, "rust; go")).toBe("Rust; Go");
		expect(fitAnswer(many, "rust; java")).toBeNull();
	});
});

describe("what the model answers", () => {
	const llm = (out: unknown) =>
		({ name: "stub", generateObject: async () => out }) as LlmProvider;

	it("keeps one supported answer per question asked", async () => {
		const good = answer({ quote: "- **Driving licence:** Yes, category B" });
		const agent = llmSubmissionAgent(
			llm({
				answers: [{ ...good, ref: "9" }, good, { ...good, answer: "Yes" }],
			}),
			PROFILE,
			APPROVED,
		);
		expect(
			await agent.answers([
				{ ref: "1", label: "Do you drive?", kind: "text", options: [] },
			]),
		).toEqual([good]);
	});

	it("drops page actions that name nothing", async () => {
		const raw = { ref: "", value: "", reason: "" };
		const agent = llmSubmissionAgent(
			llm({
				actions: [
					{ ...raw, type: "fill", ref: "1" },
					{ ...raw, type: "submit" },
					{ ...raw, type: "submit", ref: "2" },
				],
			}),
			PROFILE,
			APPROVED,
		);
		expect(
			await agent.step({
				fields: [],
				values: [],
				controls: [],
				errors: [],
				problems: [],
			}),
		).toEqual([{ type: "submit", ref: "2" }]);
	});
});
