/**
 * Tests for the model-facing tool declarations (extensions/tool-schema.ts).
 *
 * A declared tool's description and parameters go out with every request, so
 * their size is a cost paid on every turn. These tests pin that cost, and pin
 * that the cheaper crop schema (one object with the three forms as optional
 * keys) plus `checkCropEntries` accept exactly what the union of three objects
 * it replaced accepted.
 *
 * Run:
 *   node --experimental-strip-types --test extensions/__tests__/tool-schema.test.ts
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { Type } from "typebox";
import * as Value from "typebox/value";
import {
	ANALYZE_IMAGE_TOOL,
	AnalyzeImageParams,
	CropEntrySchema,
	GENERATE_IMAGE_TOOL,
	GenerateImageOutput,
	GenerateImageParams,
	MULTIMODAL_PROXY_NAMESPACE,
	NAMED_REGIONS,
	type CropEntryArg,
} from "../tool-schema.ts";
import { checkCropEntries, generateDetailsForTranscript, namedRegions, resolveRegion } from "../internal.ts";

// ── helpers ───────────────────────────────────────────────────────────────

/** Pi's measure of a declaration: `JSON.stringify({ name, description, parameters }).length / 3.5`. */
function declaredTokens(tool: { name: string; description: string; parameters: unknown }): number {
	return JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }).length / 3.5;
}

/** Pi's `firstSentence`: up to the first period followed by whitespace, or the first line. Codemode summaries show only this. */
function firstSentence(text: string): string {
	return (/^(?:[^.\n]|\.(?=\S))*\.?/.exec(text)?.[0] ?? text).trim();
}

const BOX = { x: 0.25, y: 0.5, width: 0.5, height: 0.5 };

/** Whether a call reaches the handler's crop check, and whether that check passes. */
function accepted(args: Record<string, unknown>): boolean {
	if (!Value.Check(AnalyzeImageParams, args)) return false;
	const images = args.images as string[];
	return checkCropEntries((args.crop ?? []) as CropEntryArg[], images.length).ok;
}

/**
 * The crop schema these tests guard the replacement of: a union of three
 * objects, as declared up to 1.26.2. Kept here as the reference for what a
 * crop entry may be.
 */
const REFERENCE_UNION = Type.Union(
	[
		Type.Object(
			{
				image_index: Type.Integer({ minimum: 0 }),
				region: Type.Union([...NAMED_REGIONS].map((region) => Type.Literal(region))),
			},
			{ additionalProperties: false },
		),
		Type.Object({ image_index: Type.Integer({ minimum: 0 }), normalized: Type.Object({
			x: Type.Number(), y: Type.Number(), width: Type.Number(), height: Type.Number(),
		}) }, { additionalProperties: false }),
		Type.Object({ image_index: Type.Integer({ minimum: 0 }), pixels: Type.Object({
			x: Type.Number(), y: Type.Number(), width: Type.Number(), height: Type.Number(),
		}) }, { additionalProperties: false }),
	],
);

// ── cost ──────────────────────────────────────────────────────────────────

describe("tool-schema: declared cost", () => {
	it("analyze_image stays within its token budget (was 1,033 in 1.26.2)", () => {
		const tokens = declaredTokens(ANALYZE_IMAGE_TOOL);
		assert.ok(tokens <= 690, `analyze_image declares ${tokens.toFixed(0)} tokens; the budget is 690`);
	});

	it("analyze_image parameters stay near the 350-token target (were 641 in 1.26.2)", () => {
		const tokens = JSON.stringify(AnalyzeImageParams).length / 3.5;
		assert.ok(tokens <= 400, `analyze_image parameters declare ${tokens.toFixed(0)} tokens; the budget is 400`);
	});

	it("generate_image is not declared, so it costs no schema tokens", () => {
		assert.equal(GENERATE_IMAGE_TOOL.exposure, "codemode");
	});
});

// ── generate_image: what a script's author reads before the call ──────────

describe("tool-schema: generate_image cost warning", () => {
	it("leads the description, which is all that codemode summaries and search hits show", () => {
		assert.match(firstSentence(GENERATE_IMAGE_TOOL.description), /costs money/);
	});

	it("is in the namespace line, the only place the codemode section names the tool", () => {
		assert.match(MULTIMODAL_PROXY_NAMESPACE.description ?? "", /costs money/);
	});

	it("is in the guidelines codemode shows with the declaration", () => {
		assert.ok(GENERATE_IMAGE_TOOL.promptGuidelines?.some((guideline) => /costs money/.test(guideline)));
	});

	it("is in the namespace instructions, which api() shows only while they stay under 400 characters", () => {
		const instructions = MULTIMODAL_PROXY_NAMESPACE.instructions ?? "";
		assert.match(instructions, /costs money/);
		assert.ok(instructions.length <= 400, `instructions are ${instructions.length} characters`);
	});

	it("keeps every parameter note under the 120 characters api() summaries show whole", () => {
		for (const [name, property] of Object.entries(GenerateImageParams.properties)) {
			const note = (property as { description?: string }).description ?? "";
			assert.ok(note.length <= 120, `${name} note is ${note.length} characters`);
		}
	});

	it("says how a script shows the images", () => {
		assert.match(GENERATE_IMAGE_TOOL.description, /image\(block\)/);
	});
});

// ── generate_image: structured result ─────────────────────────────────────

describe("tool-schema: generate_image structured result", () => {
	const block = { type: "image" as const, data: "iVBORw0KGg=", mimeType: "image/png", id: "a".repeat(32), width: 1, height: 1 };

	it("images are image blocks: api() shows a script that each carries type, data, and mimeType", () => {
		const result = { ok: true, provider: "p", model: "m", images: [block], costUSD: 0.01 };
		assert.equal(Value.Check(GenerateImageOutput, result), true);
		// Without the bytes a script could not show the image, so the schema demands them.
		const withoutBytes = { type: "image", mimeType: "image/png", id: block.id, width: 1, height: 1 };
		assert.equal(Value.Check(GenerateImageOutput, { ok: true, images: [withoutBytes] }), false);
	});

	it("an error result matches the output schema without images", () => {
		assert.equal(Value.Check(GenerateImageOutput, { ok: false, error: "no model" }), true);
	});

	it("generateDetailsForTranscript drops the bytes and keeps what the renderer reads", () => {
		const structured = { ok: true, provider: "p", model: "m", images: [block], costUSD: 0.01 };
		const details = generateDetailsForTranscript(structured);
		assert.deepEqual(details, {
			ok: true,
			provider: "p",
			model: "m",
			images: [{ mimeType: "image/png", id: block.id, width: 1, height: 1 }],
			costUSD: 0.01,
		});
		assert.ok(!JSON.stringify(details).includes(block.data), "details never carry image bytes");
		// The structured result itself is left alone: scripts still get the blocks.
		assert.equal(structured.images[0].data, block.data);
	});

	it("generateDetailsForTranscript passes results without an images array through", () => {
		assert.deepEqual(generateDetailsForTranscript({ ok: false, error: "x" }), { ok: false, error: "x" });
	});
});

// ── analyze_image: parameters ─────────────────────────────────────────────

describe("tool-schema: analyze_image parameters", () => {
	const properties = AnalyzeImageParams.properties as Record<string, Record<string, unknown>>;

	it("keeps every parameter, with images and question required", () => {
		assert.deepEqual(Object.keys(properties).sort(), ["crop", "images", "model", "question", "reason"]);
		assert.deepEqual(AnalyzeImageParams.required, ["images", "question"]);
		assert.equal(properties.images.minItems, 1);
		assert.equal(properties.images.maxItems, 20);
	});

	it("keeps all three crop forms behind one required 0-based image_index", () => {
		const entry = CropEntrySchema.properties as Record<string, Record<string, unknown>>;
		assert.deepEqual(CropEntrySchema.required, ["image_index"]);
		assert.deepEqual(Object.keys(entry).sort(), ["image_index", "normalized", "pixels", "region"]);
		assert.equal(entry.image_index.minimum, 0);
		assert.equal(CropEntrySchema.additionalProperties, false);
		for (const form of ["normalized", "pixels"]) {
			assert.deepEqual((entry[form] as { required: string[] }).required, ["x", "y", "width", "height"]);
		}
	});

	it("offers exactly the regions the crop resolver knows, as a string enum", () => {
		const region = (CropEntrySchema.properties as Record<string, Record<string, unknown>>).region;
		assert.equal(region.type, "string");
		assert.deepEqual([...(region.enum as readonly string[])].sort(), [...namedRegions()].sort());
		assert.deepEqual([...NAMED_REGIONS].sort(), [...namedRegions()].sort());
		for (const name of namedRegions()) {
			const rectangle = resolveRegion(name);
			assert.ok(rectangle.width > 0 && rectangle.height > 0, name);
		}
	});
});

// ── analyze_image: crop acceptance ────────────────────────────────────────

describe("tool-schema: crop acceptance matches the union it replaced", () => {
	const withCrop = (crop: unknown[], images = 2) => ({ images: new Array(images).fill("shot.png"), question: "q", crop });

	const samples: Array<[string, unknown]> = [
		["named region", [{ image_index: 0, region: "bottom-right" }]],
		["normalized box", [{ image_index: 1, normalized: BOX }]],
		["pixel box", [{ image_index: 0, pixels: { x: 10, y: 20, width: 30, height: 40 } }]],
		["one entry per image", [{ image_index: 0, region: "top" }, { image_index: 1, pixels: BOX }]],
		["no form", [{ image_index: 0 }]],
		["two forms in one entry", [{ image_index: 0, region: "center", normalized: BOX }]],
		["unknown region", [{ image_index: 0, region: "middle" }]],
		["unknown key", [{ image_index: 0, region: "center", zoom: 2 }]],
		["negative index", [{ image_index: -1, region: "center" }]],
		["missing index", [{ region: "center" }]],
		["fractional index", [{ image_index: 0.5, region: "center" }]],
		["incomplete box", [{ image_index: 0, normalized: { x: 0, y: 0, width: 1 } }]],
		["string in box", [{ image_index: 0, pixels: { x: "0", y: 0, width: 1, height: 1 } }]],
	];

	for (const [label, crop] of samples) {
		it(`${label}: accepted as before`, () => {
			const before = Value.Check(REFERENCE_UNION, crop[0]) && checkCropEntries(crop as CropEntryArg[], 2).ok;
			assert.equal(accepted(withCrop(crop)), before, label);
		});
	}

	it("accepted calls reach the handler as the same CropEntry the union produced", () => {
		const crop = [
			{ image_index: 1, region: "bottom-right" as const },
			{ image_index: 0, normalized: BOX },
		];
		assert.equal(accepted(withCrop(crop)), true);
		assert.deepEqual(checkCropEntries(crop, 2).entries, crop);
	});

	it("rejects a second crop for the same image and an index past the image list", () => {
		assert.equal(accepted(withCrop([{ image_index: 0, region: "top" }, { image_index: 0, region: "bottom" }])), false);
		assert.equal(accepted(withCrop([{ image_index: 2, region: "top" }])), false);
	});
});

// ── checkCropEntries ──────────────────────────────────────────────────────

describe("checkCropEntries", () => {
	it("accepts an empty list", () => {
		assert.deepEqual(checkCropEntries([], 1), { ok: true, entries: [] });
	});

	it("narrows each entry to its one form, in order", () => {
		const entries = [
			{ image_index: 1, pixels: BOX },
			{ image_index: 0, region: "center" as const },
			{ image_index: 2, normalized: BOX },
		];
		assert.deepEqual(checkCropEntries(entries, 3), { ok: true, entries });
	});

	it("treats a null form as absent, as a host that coerces would", () => {
		// Reachable only where nothing validates or coerces the arguments first.
		const nullRegion = { image_index: 0, region: null } as unknown as CropEntryArg;
		assert.deepEqual(checkCropEntries([{ ...nullRegion, normalized: BOX }], 1), {
			ok: true,
			entries: [{ image_index: 0, normalized: BOX }],
		});
		assert.deepEqual(checkCropEntries([nullRegion], 1), {
			ok: false,
			error: "Error: crop for image 0 must have exactly one of region, normalized, or pixels (got none).",
		});
	});

	it("names the forms when an entry has none or several", () => {
		assert.deepEqual(
			checkCropEntries([{ image_index: 0 }], 1),
			{ ok: false, error: "Error: crop for image 0 must have exactly one of region, normalized, or pixels (got none)." },
		);
		assert.deepEqual(
			checkCropEntries([{ image_index: 0, region: "center", pixels: BOX, normalized: BOX }], 1),
			{ ok: false, error: "Error: crop for image 0 must have exactly one of region, normalized, or pixels (got region + normalized + pixels)." },
		);
	});

	it("rejects a duplicate index and an index out of range, with the valid range", () => {
		assert.deepEqual(
			checkCropEntries([{ image_index: 0, region: "top" }, { image_index: 0, region: "bottom" }], 3),
			{ ok: false, error: "Error: duplicate crop for image index 0. At most one crop per image." },
		);
		assert.deepEqual(
			checkCropEntries([{ image_index: 3, region: "top" }], 3),
			{ ok: false, error: "Error: crop image_index 3 is out of range (0-2)." },
		);
	});
});
