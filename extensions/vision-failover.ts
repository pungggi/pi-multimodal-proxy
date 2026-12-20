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

/**
 * The failure behind a response pi-ai resolved instead of thrown. pi-ai does
 * not throw for HTTP 429/5xx or network errors: it ends the stream with an
 * AssistantMessage whose stopReason is "error" and whose errorMessage carries
 * the provider's text. Read as an answer, that is an empty response.
 */
export function errorFromResponse(response: AssistantMessage): Error {
	const message = response.errorMessage || "vision model stopped with an error";
	const error = new Error(message) as Error & { status?: number };
	// pi-ai prefixes provider errors with the HTTP status ("429: {…}"). Carry it
	// so the status-code classification applies exactly as it does to thrown
	// API errors, even when the body text has no recognizable keyword.
	// The separator is part of the pattern: a message that merely starts with a
	// number ("500 images could not be decoded") carries no status.
	const status = /^(\d{3})(?::|\s+(?=[{"']))/.exec(message)?.[1];
	if (status) error.status = Number(status);
	return error;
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
				failure = err;
			}
			lastErr = failure;
			if (isAbortError(failure)) throw failure;
			// A cancel racing a provider failure must still surface as cancellation,
			// not as the last transient error (review: error misclassification).
			if (options.signal?.aborted) throw createAbortError();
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
