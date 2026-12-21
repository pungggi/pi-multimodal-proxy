/**
 * Vision-call retry and fallback-model failover.
 *
 * Host-independent on purpose (same split as `tool-schema.ts`): everything
 * that needs a Pi ExtensionContext (consent, model registry, auth, UI) stays
 * in vision-proxy.ts. This module only knows candidates (a provider/modelId
 * pair plus a bound call) and the rules for retrying and failing over between
 * them, so the rules are unit-testable without a host.
 *
 * Issue #49 is the reason this is a module of its own: the fallback model had
 * never been used because the rules were wired up with arguments in the wrong
 * order, and nothing could test them.
 */

import type { AssistantMessage, ProviderStreamOptions } from "@earendil-works/pi-ai";
// Explicit `.ts` path: the test runner is plain Node, which has no `.js` → `.ts`
// mapping for relative imports; the extension host accepts both spellings.
import {
	createAbortError,
	isAbortError,
	isTransientVisionError,
	retryDelayMs,
	sleepWithAbort,
	type VisionConfig,
} from "./internal.ts";

/** Options passed through to every provider call (primary, retries, fallback). */
export interface VisionCallOptions {
	signal?: AbortSignal;
	onPayload?: ProviderStreamOptions["onPayload"];
}

/**
 * A fully-resolved vision-model candidate: the provider/modelId pair (for
 * fallback-vs-primary comparison) and a bound call carrying auth. Keeping the
 * call as a closure sidesteps Model<Api> generic variance entirely.
 */
export interface VisionCandidate {
	provider: string;
	modelId: string;
	complete: (options: VisionCallOptions) => Promise<AssistantMessage>;
}

/** Winning response plus the provider/modelId that actually answered. */
export interface VisionResult {
	response: AssistantMessage;
	usedFallback: boolean;
	usedProvider: string;
	usedModelId: string;
}

/** What completeWithFallback needs beyond the candidates themselves. */
export interface FailoverSettings {
	/** Extra attempts per candidate for transient failures (config.retryMax). */
	retryMax: number;
	/** Reported once, right before the fallback's first call, with the primary's failure. */
	onFallback?: (error: unknown) => void;
	/** Backoff before retry attempt N (0-based). Defaults to retryDelayMs; tests pass 0. */
	delayMs?: (attempt: number) => number;
}

/** pi-ai puts the HTTP status in front of its provider messages ("429: {…}", older builds "429 {…}"). */
const LEADING_STATUS = /^(\d{3})(?::|\s+(?=[{"']))/;

/**
 * Carry the leading HTTP status of an error message on the error itself, so the
 * status-code classification applies the same way to a thrown error and to one
 * pi-ai resolved. Only an error without a usable status of its own is wrapped,
 * and only when a separator follows the digits: a message that merely starts
 * with a number ("500 images could not be decoded") carries no status.
 */
export function withLeadingStatus(err: unknown): unknown {
	if (!(err instanceof Error)) return err;
	const status = LEADING_STATUS.exec(err.message)?.[1];
	if (!status) return err;
	// Only a finite number counts as the error's own status: undefined, null or
	// a string is what the classification ignores, so it must not block the tag.
	const { status: own, statusCode } = err as Error & { status?: unknown; statusCode?: unknown };
	if ([own, statusCode].some((value) => typeof value === "number" && Number.isFinite(value))) return err;
	const tagged = new Error(err.message, { cause: err }) as Error & { status?: number };
	Object.assign(tagged, err); // keep the provider's extra properties (code, response, …)
	tagged.name = err.name;
	tagged.stack = err.stack;
	tagged.status = Number(status);
	return tagged;
}

/**
 * The failure behind a response pi-ai resolved instead of thrown. pi-ai does
 * not throw for HTTP 429/5xx or network errors: it ends the stream with an
 * AssistantMessage whose stopReason is "error" and whose errorMessage carries
 * the provider's text. Read as an answer, that is an empty response.
 */
export function errorFromResponse(response: AssistantMessage): Error {
	return withLeadingStatus(new Error(response.errorMessage || "vision model stopped with an error")) as Error;
}

/**
 * The texts pi-ai uses when a model declines a request instead of failing:
 * a content filter, a safety or recitation block, a guardrail, a refusal. A
 * refusal is the model's answer, so it is neither retried nor passed on to the
 * fallback model. pi-ai reports these only as text with stopReason "error".
 * Every alternative starts with a fixed pi-ai prefix, so a provider error whose
 * body merely mentions a filter or safety stays on the failure path, and so
 * does a refusal pi-ai words differently.
 */
const REFUSAL_RE =
	/^(?:Provider finish_reason: content_filter|The model refused to complete the request|[A-Za-z]+ prompt blocked: |Provider stopped with: (?:sensitive|refusal|content_filter(?:ed)?|guardrail_intervened|(?:image_)?(?:safety|recitation|prohibited_content)|blocklist|spii))/i;

export function isRefusal(err: unknown): boolean {
	return err instanceof Error && REFUSAL_RE.test(err.message);
}

/** The fallback model to use, as the caller's registry resolved it. */
export interface FallbackModelChoice<T> {
	provider: string;
	modelId: string;
	model: T;
}

/**
 * Whether the configured fallback model may take over for `primary`, and
 * which model it is. Each gate below silently disables the fallback:
 *
 * - a fallback is configured;
 * - it is not the primary itself: as the "fallback" it would only repeat the
 *   call that just failed;
 * - its provider has data-egress consent: failure handling must never bypass
 *   the consent gate;
 * - it is in the registry and supports image input, the only kind of call
 *   that can fail over. Video and audio media go out as native bytes to a
 *   video-capable model, so they have no fallback.
 *
 * The gates run in this order: a provider without consent is never looked up.
 */
export function pickFallbackModel<T extends { input: readonly string[] }>(
	config: Pick<VisionConfig, "fallbackProvider" | "fallbackModelId">,
	primary: Pick<VisionCandidate, "provider" | "modelId">,
	hasConsent: (provider: string) => boolean,
	find: (provider: string, modelId: string) => T | undefined,
): FallbackModelChoice<T> | null {
	const { fallbackProvider: provider, fallbackModelId: modelId } = config;
	if (!provider || !modelId) return null;
	if (primary.provider === provider && primary.modelId === modelId) return null;
	// Consent gate: failure handling must never bypass data-egress consent.
	if (!hasConsent(provider)) return null;
	const model = find(provider, modelId);
	if (!model || !model.input.includes("image")) return null;
	return { provider, modelId, model };
}

/**
 * Run `primary`, retry transient failures (429 / 5xx / network) with backoff,
 * and once the primary gives up, or fails hard (e.g. 401), run the fallback
 * for exactly one round, including its own retries. `resolveFallback` is null
 * for calls that have no fallback model.
 *
 * Failures arrive two ways and take the same path: an error thrown by the
 * provider call, or a response with stopReason "error" (issue #49).
 *
 * User aborts are never retried and never failed over.
 */
export async function completeWithFallback(
	primary: VisionCandidate,
	resolveFallback: (() => Promise<VisionCandidate | null>) | null,
	options: VisionCallOptions,
	settings: FailoverSettings,
): Promise<VisionResult> {
	const delayMs = settings.delayMs ?? retryDelayMs;
	let lastErr: unknown;
	let fallbackTried = false;
	for (let candIdx = 0; ; candIdx++) {
		let candidate: VisionCandidate;
		if (candIdx === 0) {
			candidate = primary;
		} else {
			// The fallback gets exactly one round: re-resolving it after failure
			// would retry the same model forever.
			if (fallbackTried || !resolveFallback) break;
			fallbackTried = true;
			// Resolving the fallback is a recovery step (registry, auth lookup). When it
			// fails, the primary's error is still the one to report; only a cancel
			// wins over it.
			let fallback: VisionCandidate | null = null;
			try {
				fallback = await resolveFallback();
			} catch (err) {
				if (isAbortError(err) || options.signal?.aborted) throw createAbortError();
			}
			// A cancel while the fallback was being resolved is still a cancel,
			// whether or not a fallback came out of it.
			if (options.signal?.aborted) throw createAbortError();
			if (!fallback) break;
			candidate = fallback;
			try {
				settings.onFallback?.(lastErr);
			} catch {
				// A failed notification must not cost the fallback attempt.
			}
		}
		const attempts = 1 + (Number.isFinite(settings.retryMax) ? Math.max(0, Math.trunc(settings.retryMax)) : 0);
		for (let attempt = 0; attempt < attempts; attempt++) {
			let failure: unknown;
			try {
				const response = await candidate.complete(options);
				if (response.stopReason !== "error") {
					return {
						response,
						usedFallback: candIdx > 0,
						usedProvider: candidate.provider,
						usedModelId: candidate.modelId,
					};
				}
				failure = errorFromResponse(response);
			} catch (err) {
				// A thrown error gets the same leading-status treatment as a resolved one.
				failure = withLeadingStatus(err);
			}
			lastErr = failure;
			if (isAbortError(failure)) throw failure;
			// A cancel racing a provider failure must still surface as cancellation,
			// not as the last transient error (review: error misclassification).
			if (options.signal?.aborted) throw createAbortError();
			// A refusal is an answer, not a failure: no retry, no other provider.
			if (isRefusal(failure)) throw failure;
			if (!isTransientVisionError(failure)) break; // hard error → try the next candidate
			if (attempt + 1 < attempts) {
				const slept = await sleepWithAbort(delayMs(attempt), options.signal);
				// Abort during the backoff sleep → cancel, not the transient error.
				if (!slept) throw createAbortError();
			}
		}
	}
	if (lastErr instanceof Error) throw lastErr;
	// A provider that throws a non-Error still deserves a readable message.
	throw new Error(lastErr === undefined || lastErr === null ? "vision model call failed" : String(lastErr));
}
