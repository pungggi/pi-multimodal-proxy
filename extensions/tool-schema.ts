/**
 * Model-facing declarations of the two tools: what Pi and the model learn
 * about `analyze_image` and `generate_image` before either runs.
 *
 * Why a module of its own: a declared tool's description and parameters go
 * out with every request, so their size is a cost paid on every turn. Keeping
 * the declarations apart from the extension host lets
 * `__tests__/tool-schema.test.ts` load them without Pi and pin that cost.
 * Imports stay limited to `typebox` at runtime for the same reason.
 */

import { Type, type Static, type TSchema } from "typebox";

// ── Declaration shape ──────────────────────────────────────────────────────

/**
 * The fields of Pi's `ToolDefinition` that a tool declares; `execute` is added
 * where the extension registers it. A structural subset, like the other
 * Pi ≥ 0.99 API shapes in this package.
 */
export interface ToolDeclaration<TParams extends TSchema = TSchema> {
	name: string;
	label: string;
	/** Sent to the model with every request while the tool is declared. */
	description: string;
	/** One line in the system prompt's tool list while the tool is declared. */
	promptSnippet?: string;
	/**
	 * Bullets in the system prompt's rules while the tool is declared. Codemode
	 * carries them with the tool's declaration, which is where a `codemode`
	 * tool's guidelines reach the model.
	 */
	promptGuidelines?: string[];
	parameters: TParams;
	/**
	 * JSON Schema of `structuredContent`. Codemode scripts receive that value
	 * in place of `content`, so anything a script needs must be in there.
	 */
	outputSchema?: TSchema;
	/**
	 * `direct`: declared to the model while active. `codemode`: callable from
	 * scripts as soon as it is registered, but not declared until a session
	 * activates it by name.
	 */
	exposure: "direct" | "codemode";
	/** How codemode groups the tool, and what it says about the group. */
	namespace: { name: string; description?: string; instructions?: string };
	/** MCP-style hints; a permission extension may act on them. */
	annotations: {
		readOnlyHint: boolean;
		destructiveHint: boolean;
		idempotentHint: boolean;
		openWorldHint: boolean;
	};
}

// ── analyze_image ──────────────────────────────────────────────────────────

/**
 * Every named crop region a model may pass. `NamedRegion` derives from this
 * list and `internal.ts` maps each name to a rectangle (`Record<NamedRegion,…>`),
 * so the declared schema and the resolver cannot drift apart.
 */
export const NAMED_REGIONS = [
	"top-left", "top-right",
	"bottom-left", "bottom-right",
	"top", "bottom", "left", "right",
	"center",
	"top-half", "bottom-half", "left-half", "right-half",
] as const;

export type NamedRegion = (typeof NAMED_REGIONS)[number];

/** `{ x, y, width, height }` in the unit the description names. */
const BoxSchema = (description: string) =>
	Type.Object({ x: Type.Number(), y: Type.Number(), width: Type.Number(), height: Type.Number() }, { description });

/**
 * One `crop` entry. The three forms are optional keys of one object rather
 * than a union of three objects: a union repeats `image_index` in every branch
 * and cost about 60 more tokens per request. The schema still requires the
 * index, bounds it, types every box, and rejects unknown keys; "exactly one
 * form per entry" is what it gives up, so `checkCropEntries` (internal.ts)
 * enforces that with a recovery-style error before anything is cropped.
 */
export const CropEntrySchema = Type.Object(
	{
		image_index: Type.Integer({ minimum: 0, description: "0-based index into images" }),
		region: Type.Optional({ ...Type.Enum(NAMED_REGIONS), type: "string" }),
		normalized: Type.Optional(BoxSchema("0..1 fractions of the image")),
		pixels: Type.Optional(BoxSchema("Absolute pixels")),
	},
	{ additionalProperties: false },
);

export type CropEntryArg = Static<typeof CropEntrySchema>;

export const AnalyzeImageParams = Type.Object({
	images: Type.Array(Type.String(), {
		description: "File paths or `image=\"<id>\"` ids",
		minItems: 1,
		maxItems: 20,
	}),
	question: Type.String({ description: "Max 4000 chars" }),
	model: Type.Optional(Type.String({ description: "Vision model as provider/model-id" })),
	crop: Type.Optional(
		Type.Array(CropEntrySchema, {
			description: "One entry per image at most; each has exactly one of region, normalized, or pixels",
		}),
	),
	reason: Type.Optional(Type.String({ description: "Logged for analytics only" })),
});

export type AnalyzeImageArgs = Static<typeof AnalyzeImageParams>;

/**
 * outputSchema of analyze_image (pi ≥ 0.99): codemode scripts and other
 * programmatic callers receive this structuredContent instead of the text
 * fence; the model still sees `content`. Declared but harmlessly ignored by
 * older hosts.
 */
export const AnalyzeImageOutput = Type.Object({
	ok: Type.Boolean({ description: "Whether the analysis succeeded." }),
	text: Type.String({ description: "The analysis text (same content the model sees, without the XML fence)." }),
	error: Type.Optional(Type.String({ description: "Failure message, present when ok is false." })),
	cached: Type.Optional(Type.Boolean({ description: "True when served from the per-session tool cache." })),
	provider: Type.Optional(Type.String({ description: "Provider that answered (fallback-aware)." })),
	model: Type.Optional(Type.String({ description: "Model id that answered (fallback-aware)." })),
	latencyMs: Type.Optional(Type.Number()),
	groundingFormat: Type.Optional(Type.String()),
	images: Type.Optional(
		Type.Array(
			Type.Object({
				id: Type.String({ description: "Stable image id usable for recall (image=\"...\")." }),
				filename: Type.Optional(Type.String()),
				width: Type.Optional(Type.Number()),
				height: Type.Optional(Type.Number()),
				crop: Type.Optional(
					Type.Object(
						{ x: Type.Number(), y: Type.Number(), width: Type.Number(), height: Type.Number() },
						{
							// PR #34 review: options argument, not a property — a raw-string
							// "description" inside the properties map makes the schema invalid.
							description:
								"Absolute-pixel crop applied before the call; add (x, y) to returned coordinates to map back to the full image.",
						},
					),
				),
			}),
		),
	),
});

/**
 * Shared by both tools. Codemode's section lists the `description` as one line
 * on every request; `instructions` are what `api("multimodal-proxy")` returns
 * above the tools, as long as they stay under 400 characters.
 */
export const MULTIMODAL_PROXY_NAMESPACE = {
	name: "multimodal-proxy",
	// The only place the model meets generate_image before it looks the
	// namespace up, so it names the tool's cost.
	description: "Image analysis with crops and grounding; image generation, which costs money per call",
	instructions:
		"generate_image costs money on every call: use it only when the user asks for an image to be created, not speculatively. " +
		'Prefer it to models.generateImages(): it enforces the provider consent gate, reports the cost, and keeps each image under an image="<id>" id that analyze_image can re-analyze or crop.',
} as const;

export const ANALYZE_IMAGE_TOOL: ToolDeclaration<typeof AnalyzeImageParams> = {
	name: "analyze_image",
	label: "Analyze Image",
	description: [
		"Targeted image analysis with cropping and model-native grounding support.",
		"",
		"Use it when a cached image description lacks a detail you need, to compare or cross-reference images, or to focus on a region. The result is authoritative for the question asked; the cached generic description stays the default for everything else.",
		"",
		"Images are file paths or the `image=\"<id>\"` of any earlier `<vision_proxy_*>` fence. An id re-examines or crops an image the user shared earlier, even if it is no longer attached.",
		"",
		"Crops (one per image, keyed by `image_index`): `region` when you don't know the dimensions, else `normalized` (0..1 fractions) for a precise cut. Use `pixels` only with authoritative coordinates, from a prior fence's `width`/`height` or a grounded response.",
		"",
		"Fences carry `width`, `height`, and `filename`, and a crop adds `crop_origin=\"x,y\"`: add the origin to returned coordinates to map them back to the full image.",
	].join("\n"),
	promptSnippet: "Targeted image analysis with crop and grounding support",
	promptGuidelines: [
		"Use analyze_image when you need specific details about an image that the cached description doesn't cover.",
		"The tool supports cropping - use region, normalized, or pixel coordinates to focus on a specific area.",
		"Results include image dimensions, filename, and grounding format metadata in the response fence.",
	],
	// MCP-style hints: analysis is read-only but sends image data to the
	// configured vision provider.
	annotations: {
		readOnlyHint: true,
		destructiveHint: false,
		idempotentHint: false,
		openWorldHint: true,
	},
	namespace: MULTIMODAL_PROXY_NAMESPACE,
	outputSchema: AnalyzeImageOutput,
	parameters: AnalyzeImageParams,
	exposure: "direct",
};

// ── generate_image ─────────────────────────────────────────────────────────

export const GenerateImageParams = Type.Object({
	// Notes stay under 120 characters: codemode's `api()` summaries cut longer ones.
	prompt: Type.String({
		description: "What to draw; 1-4000 chars. Include style and aspect-ratio cues the provider supports.",
	}),
	model: Type.Optional(
		Type.String({ description: "Image-generation model as provider/model-id; default: the first keyed one." }),
	),
	reason: Type.Optional(Type.String({ description: "Logged for analytics only" })),
});

export type GenerateImageArgs = Static<typeof GenerateImageParams>;

/**
 * outputSchema of generate_image: codemode scripts receive this
 * structuredContent instead of the text + image blocks.
 */
export const GenerateImageOutput = Type.Object({
	ok: Type.Boolean({ description: "Whether generation succeeded." }),
	error: Type.Optional(Type.String({ description: "Failure message, present when ok is false." })),
	provider: Type.Optional(Type.String({ description: "Provider that generated the images." })),
	model: Type.Optional(Type.String({ description: "Model id that generated the images." })),
	images: Type.Optional(
		Type.Array(
			Type.Object({
				// An image block plus its recall id. The tool is a codemode tool, so
				// the pixels reach the model only if a script shows them: `image(block)`
				// takes these three fields, exactly as for `models.generateImages()`.
				type: Type.Literal("image", { description: "Image block: pass it to image() to show it." }),
				data: Type.String({ description: "Base64 image bytes." }),
				mimeType: Type.String(),
				id: Type.String({ description: "Stable image id usable for recall (image=\"...\") and analyze_image." }),
				width: Type.Optional(Type.Number()),
				height: Type.Optional(Type.Number()),
			}),
		),
	),
	costUSD: Type.Optional(Type.Number({ description: "Reported generation cost, when the provider returned usage." })),
});

export const GENERATE_IMAGE_TOOL: ToolDeclaration<typeof GenerateImageParams> = {
	name: "generate_image",
	label: "Generate Image",
	// Not declared. It cost about 280 tokens on every request while going
	// uncalled for a month, and every call costs money. Scripts call it as
	// `tools.generate_image(...)`; a session that wants it declared names it in
	// `--tools +generate_image` or `defaultTools`.
	exposure: "codemode",
	description: [
		// Codemode's `api()` summaries and search hits show the first sentence
		// only, so the cost warning leads.
		"Generate images with the session's image models; each call costs money, so use it only when the user asks for an image to be created.",
		"",
		"`prompt` says what to draw; `model` optionally picks an image-generation model as provider/model-id.",
		"Returns the generated images plus stable `image=\"<id>\"` ids that analyze_image can re-analyze or crop like any other image. In a script, show each image with `image(block)` over `result.images`.",
	].join("\n"),
	promptSnippet: "Generate images with the session's image models",
	promptGuidelines: [
		"Use generate_image only when the user explicitly asks to create an image; each call costs money.",
		'Generated images carry image="<id>" ids and can be re-analyzed or cropped with analyze_image like any other image.',
	],
	// Cost-incurring content creation: not read-only. openWorldHint — the
	// prompt leaves for the configured image provider.
	annotations: {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: false,
		openWorldHint: true,
	},
	namespace: MULTIMODAL_PROXY_NAMESPACE,
	outputSchema: GenerateImageOutput,
	parameters: GenerateImageParams,
};
