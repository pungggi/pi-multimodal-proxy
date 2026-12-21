/**
 * Retry and fallback-model failover rules (extensions/vision-failover.ts).
 *
 * Regression net for issue #49. The fallback model had never been used
 * because completeVision() declared one parameter more than its call sites
 * passed, and provider failures that pi-ai resolves instead of throws
 * (stopReason "error") were returned as if they were empty answers.
 */
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
	completeWithFallback,
	errorFromResponse,
	isRefusal,
	pickFallbackModel,
	withLeadingStatus,
	type FailoverSettings,
	type VisionCallOptions,
	type VisionCandidate,
	type VisionResult,
} from "../vision-failover.ts";

type Message = Awaited<ReturnType<VisionCandidate["complete"]>>;

const QUOTA_429 = '429 {"type":"error","error":{"type":"rate_limit_error","message":"已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。 (2056)"}}';

/** A minimal AssistantMessage; only stopReason, text and errorMessage matter here. */
function message(stopReason: Message["stopReason"], text?: string, errorMessage?: string): Message {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		api: "openai-completions",
		provider: "primary",
		model: "m1",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason,
		errorMessage,
		timestamp: 0,
	} as Message;
}

const ok = (text: string) => message("stop", text);
const providerError = (errorMessage: string) => message("error", undefined, errorMessage);
/** What pi-ai does with an HTTP error: resolve, content empty, stopReason "error". */
const quotaWall = () => providerError(QUOTA_429);

function transientError(errorMessage = QUOTA_429): Error {
	return Object.assign(new Error(errorMessage), { status: 429 });
}
const hardError = () => Object.assign(new Error("401 invalid api key"), { status: 401 });
const abortError = () => Object.assign(new Error("aborted"), { name: "AbortError" });

/** The HTTP status errorFromResponse attaches, when the message starts with one. */
const statusOf = (error: Error): number | undefined => (error as Error & { status?: number }).status;

/** A candidate whose calls are answered from a script; the last entry repeats. */
function scripted(provider: string, script: Array<Message | Error>): VisionCandidate & { calls: VisionCallOptions[] } {
	const calls: VisionCallOptions[] = [];
	return {
		provider,
		modelId: `${provider}-model`,
		calls,
		complete: async (options) => {
			calls.push(options);
			const step = script[Math.min(calls.length - 1, script.length - 1)]!;
			if (step instanceof Error) throw step;
			return step;
		},
	};
}

const fallbackOf = (primary: VisionCandidate, fallback: VisionCandidate) => async (): Promise<VisionCandidate | null> =>
	primary === fallback ? null : fallback;

/** No backoff wait, so the suite stays fast; individual tests opt into a real delay. */
const settings = (over: Partial<FailoverSettings> = {}): FailoverSettings => ({ retryMax: 0, delayMs: () => 0, ...over });

const textOf = (result: VisionResult) =>
	result.response.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map((c) => c.text)
		.join("\n");

describe("vision-failover: provider failure resolved instead of thrown (issue #49)", () => {
	it("uses the fallback model when the primary answers stopReason error", async () => {
		const primary = scripted("primary", [quotaWall()]);
		const fallback = scripted("fb", [ok("FALLBACK ANSWER")]);

		const result = await completeWithFallback(primary, fallbackOf(primary, fallback), {}, settings());

		assert.equal(result.usedFallback, true);
		assert.equal(result.usedProvider, "fb");
		assert.equal(result.usedModelId, "fb-model");
		assert.equal(textOf(result), "FALLBACK ANSWER");
		assert.equal(fallback.calls.length, 1);
	});

	it("throws the provider's own error when there is no fallback model", async () => {
		const primary = scripted("primary", [quotaWall()]);

		await assert.rejects(completeWithFallback(primary, null, {}, settings()), (err: Error) => {
			assert.match(err.message, /^429 .*rate_limit_error/);
			assert.match(err.message, /Token Plan/);
			return true;
		});
	});

	it("throws the fallback's error when the fallback fails too", async () => {
		const primary = scripted("primary", [quotaWall()]);
		const fallback = scripted("fb", [providerError('400 {"error":{"message":"image could not be processed"}}')]);

		await assert.rejects(completeWithFallback(primary, fallbackOf(primary, fallback), {}, settings()), /image could not be processed/);
		assert.deepEqual(
			[primary.calls.length, fallback.calls.length],
			[1, 1],
		);
	});

	it("does not fail over when resolving the fallback yields nothing", async () => {
		const primary = scripted("primary", [quotaWall()]);

		await assert.rejects(completeWithFallback(primary, async () => null, {}, settings()), /rate_limit_error/);
		assert.equal(primary.calls.length, 1);
	});

	it("returns a healthy primary untouched and never resolves a fallback", async () => {
		const primary = scripted("primary", [ok("PRIMARY ANSWER")]);
		let resolved = 0;

		const result = await completeWithFallback(
			primary,
			async () => {
				resolved++;
				return null;
			},
			{},
			settings(),
		);

		assert.equal(result.usedFallback, false);
		assert.equal(result.usedProvider, "primary");
		assert.equal(textOf(result), "PRIMARY ANSWER");
		assert.equal(resolved, 0);
	});

	it("returns stopReason aborted as is, without retry or fallback", async () => {
		const primary = scripted("primary", [message("aborted")]);
		const fallback = scripted("fb", [ok("FALLBACK ANSWER")]);

		const result = await completeWithFallback(primary, fallbackOf(primary, fallback), {}, settings({ retryMax: 2 }));

		assert.equal(result.response.stopReason, "aborted");
		assert.equal(primary.calls.length, 1);
		assert.equal(fallback.calls.length, 0);
	});
});

describe("vision-failover: thrown errors take the same path", () => {
	it("uses the fallback model after a thrown transient error", async () => {
		const primary = scripted("primary", [transientError()]);
		const fallback = scripted("fb", [ok("FALLBACK ANSWER")]);

		const result = await completeWithFallback(primary, fallbackOf(primary, fallback), {}, settings());

		assert.equal(result.usedFallback, true);
		assert.equal(textOf(result), "FALLBACK ANSWER");
	});

	it("uses the fallback model after a thrown hard error, without retrying the primary", async () => {
		const primary = scripted("primary", [hardError()]);
		const fallback = scripted("fb", [ok("FALLBACK ANSWER")]);

		const result = await completeWithFallback(primary, fallbackOf(primary, fallback), {}, settings({ retryMax: 3 }));

		assert.equal(textOf(result), "FALLBACK ANSWER");
		assert.equal(primary.calls.length, 1);
	});

	it("rethrows the thrown error itself when there is no fallback", async () => {
		const thrown = transientError();
		const primary = scripted("primary", [thrown]);

		await assert.rejects(
			completeWithFallback(primary, null, {}, settings()),
			(err: unknown) => err === thrown,
		);
	});

	it("turns a thrown non-Error into a readable Error", async () => {
		const primary: VisionCandidate = {
			provider: "primary",
			modelId: "m1",
			complete: async () => {
				throw "provider exploded";
			},
		};

		await assert.rejects(completeWithFallback(primary, null, {}, settings()), /^Error: provider exploded$/);
	});
});

describe("vision-failover: retry budget", () => {
	it("retries a transient failure retryMax times before the fallback", async () => {
		const primary = scripted("primary", [transientError()]);
		const fallback = scripted("fb", [ok("FALLBACK ANSWER")]);

		const result = await completeWithFallback(primary, fallbackOf(primary, fallback), {}, settings({ retryMax: 2 }));

		assert.equal(textOf(result), "FALLBACK ANSWER");
		assert.equal(primary.calls.length, 3);
		assert.equal(fallback.calls.length, 1);
	});

	it("stays on the primary when a retry recovers", async () => {
		const primary = scripted("primary", [transientError(), ok("PRIMARY ANSWER")]);
		const fallback = scripted("fb", [ok("FALLBACK ANSWER")]);

		const result = await completeWithFallback(primary, fallbackOf(primary, fallback), {}, settings({ retryMax: 2 }));

		assert.equal(result.usedFallback, false);
		assert.equal(primary.calls.length, 2);
		assert.equal(fallback.calls.length, 0);
	});

	it("applies the same budget to failures resolved with stopReason error", async () => {
		const primary = scripted("primary", [quotaWall(), ok("PRIMARY ANSWER")]);

		const result = await completeWithFallback(primary, null, {}, settings({ retryMax: 1 }));

		assert.equal(textOf(result), "PRIMARY ANSWER");
		assert.equal(primary.calls.length, 2);
	});

	it("classifies by the HTTP status pi-ai puts in front of the message", async () => {
		const overloaded = scripted("primary", [providerError('503 {"message":"upstream capacity full"}')]);
		await assert.rejects(completeWithFallback(overloaded, null, {}, settings({ retryMax: 1 })));
		assert.equal(overloaded.calls.length, 2, "503 is transient: one retry");

		const unauthorized = scripted("primary", [providerError('401 {"message":"no key for this account"}')]);
		await assert.rejects(completeWithFallback(unauthorized, null, {}, settings({ retryMax: 1 })), /no key for this account/);
		assert.equal(unauthorized.calls.length, 1, "401 is hard: no retry");
	});

	it("retries a provider error that names its status in the text", async () => {
		const named = scripted("primary", [providerError("Request failed with status code 503")]);
		await assert.rejects(completeWithFallback(named, null, {}, settings({ retryMax: 1 })));
		assert.equal(named.calls.length, 2, "503 named in the text: one retry");

		// A number at the start of a message is not a status: no retry, no failover delay.
		const notAStatus = scripted("primary", [providerError("500 images could not be decoded")]);
		await assert.rejects(completeWithFallback(notAStatus, null, {}, settings({ retryMax: 1 })), /could not be decoded/);
		assert.equal(notAStatus.calls.length, 1);
	});

	it("gives the fallback its own retries, but only one round", async () => {
		const primary = scripted("primary", [transientError()]);
		const fallback = scripted("fb", [transientError("429 fallback throttled")]);
		let resolved = 0;

		await assert.rejects(
			completeWithFallback(
				primary,
				async () => {
					resolved++;
					return fallback;
				},
				{},
				settings({ retryMax: 1 }),
			),
			/fallback throttled/,
		);
		assert.equal(resolved, 1, "the fallback is resolved exactly once");
		assert.equal(fallback.calls.length, 2, "1 + retryMax calls on the fallback");
	});
});

describe("vision-failover: cancellation", () => {
	it("rethrows an AbortError from the provider as is: no retry, no fallback", async () => {
		const thrown = abortError();
		const primary = scripted("primary", [thrown]);
		const fallback = scripted("fb", [ok("FALLBACK ANSWER")]);

		await assert.rejects(
			completeWithFallback(primary, fallbackOf(primary, fallback), {}, settings({ retryMax: 2 })),
			(err: unknown) => err === thrown,
		);
		assert.equal(primary.calls.length, 1);
		assert.equal(fallback.calls.length, 0);
	});

	it("reports a cancel that races a provider failure as cancellation", async () => {
		const controller = new AbortController();
		const primary = scripted("primary", [transientError()]);
		const fallback = scripted("fb", [ok("FALLBACK ANSWER")]);
		const first = primary.complete;
		primary.complete = async (options) => {
			controller.abort();
			return first(options);
		};

		await assert.rejects(
			completeWithFallback(primary, fallbackOf(primary, fallback), { signal: controller.signal }, settings()),
			(err: Error) => err.name === "AbortError" && err.message === "aborted",
		);
		assert.equal(fallback.calls.length, 0);
	});

	it("cancels when the signal aborts during the backoff sleep, instead of failing over", async () => {
		const controller = new AbortController();
		const primary = scripted("primary", [transientError()]);
		const fallback = scripted("fb", [ok("FALLBACK ANSWER")]);
		setTimeout(() => controller.abort(), 10);

		await assert.rejects(
			completeWithFallback(primary, fallbackOf(primary, fallback), { signal: controller.signal }, settings({ retryMax: 1, delayMs: () => 200 })),
			(err: Error) => err.name === "AbortError",
		);
		assert.equal(primary.calls.length, 1);
		assert.equal(fallback.calls.length, 0);
	});

	it("cancels when the signal aborts while the fallback is being resolved, even if there is none", async () => {
		const controller = new AbortController();
		const primary = scripted("primary", [hardError()]);

		await assert.rejects(
			completeWithFallback(
				primary,
				async () => {
					controller.abort(); // the user cancels during the fallback's auth lookup
					return null;
				},
				{ signal: controller.signal },
				settings(),
			),
			(err: Error) => err.name === "AbortError",
		);
	});

	it("hands the very same options, signal included, to the primary and the fallback", async () => {
		const primary = scripted("primary", [quotaWall()]);
		const fallback = scripted("fb", [ok("FALLBACK ANSWER")]);
		const onPayload = () => undefined;
		const options: VisionCallOptions = { signal: new AbortController().signal, onPayload };

		await completeWithFallback(primary, fallbackOf(primary, fallback), options, settings());

		assert.equal(primary.calls[0], options, "primary saw the caller's options object");
		assert.equal(fallback.calls[0], options, "fallback saw the caller's options object");
		assert.equal(fallback.calls[0]?.signal, options.signal);
		assert.equal(fallback.calls[0]?.onPayload, onPayload);
	});
});

describe("vision-failover: a failing fallback resolution or notification", () => {
	it("reports the primary's error when resolving the fallback itself throws", async () => {
		const primary = scripted("primary", [hardError()]);

		await assert.rejects(
			completeWithFallback(
				primary,
				async () => {
					throw new Error("keyring locked");
				},
				{},
				settings({ retryMax: 2 }),
			),
			/401 invalid api key/,
		);
		assert.equal(primary.calls.length, 1);
	});

	it("still cancels when resolving the fallback throws an AbortError", async () => {
		const primary = scripted("primary", [hardError()]);

		await assert.rejects(
			completeWithFallback(
				primary,
				async () => {
					throw abortError();
				},
				{},
				settings(),
			),
			(err: Error) => err.name === "AbortError",
		);
	});

	it("calls the fallback even when the notification callback throws", async () => {
		const primary = scripted("primary", [hardError()]);
		const fallback = scripted("fb", [ok("FALLBACK ANSWER")]);

		const result = await completeWithFallback(primary, fallbackOf(primary, fallback), {}, {
			...settings(),
			onFallback: () => {
				throw new Error("ui gone");
			},
		});

		assert.equal(textOf(result), "FALLBACK ANSWER");
	});

	it("treats a non-finite retry budget as no retries", async () => {
		const primary = scripted("primary", [ok("PRIMARY ANSWER")]);

		const result = await completeWithFallback(primary, null, {}, settings({ retryMax: Number.NaN }));

		assert.equal(textOf(result), "PRIMARY ANSWER");
		assert.equal(primary.calls.length, 1);
	});
});

describe("vision-failover: fallback notification", () => {
	it("reports the primary's failure once, before the fallback runs", async () => {
		const order: string[] = [];
		const primary = scripted("primary", [hardError()]);
		const fallback = scripted("fb", [ok("FALLBACK ANSWER")]);
		const first = fallback.complete;
		fallback.complete = async (options) => {
			order.push("fallback call");
			return first(options);
		};

		await completeWithFallback(primary, fallbackOf(primary, fallback), {}, {
			...settings(),
			onFallback: (err) => order.push(`notice: ${err instanceof Error ? err.message : String(err)}`),
		});

		assert.deepEqual(order, ["notice: 401 invalid api key", "fallback call"]);
	});

	it("stays silent while the primary is healthy", async () => {
		const primary = scripted("primary", [ok("PRIMARY ANSWER")]);
		const fallback = scripted("fb", [ok("FALLBACK ANSWER")]);
		let notices = 0;

		await completeWithFallback(primary, fallbackOf(primary, fallback), {}, {
			...settings(),
			onFallback: () => {
				notices++;
			},
		});

		assert.equal(notices, 0);
	});
});

describe("vision-failover: a refusal is an answer", () => {
	for (const wording of [
		"Provider finish_reason: content_filter",
		"The model refused to complete the request",
		"Provider stopped with: sensitive",
		"Provider stopped with: content_filtered",
		"Provider stopped with: guardrail_intervened",
		"Provider stopped with: SAFETY",
		"Provider stopped with: IMAGE_SAFETY",
		"Provider stopped with: BLOCKLIST",
		"Google prompt blocked: OTHER",
	]) {
		it(`does not retry or fail over on: ${wording}`, async () => {
			const primary = scripted("primary", [providerError(wording)]);
			const fallback = scripted("fb", [ok("FALLBACK ANSWER")]);
			let notices = 0;

			await assert.rejects(
				completeWithFallback(primary, fallbackOf(primary, fallback), {}, {
					...settings({ retryMax: 2 }),
					onFallback: () => {
						notices++;
					},
				}),
				(err: Error) => err.message === wording,
			);
			assert.equal(primary.calls.length, 1);
			assert.equal(fallback.calls.length, 0);
			assert.equal(notices, 0);
		});
	}

	it("the same when the refusal arrives as a thrown error", async () => {
		const primary = scripted("primary", [new Error("Google prompt blocked: OTHER")]);
		const fallback = scripted("fb", [ok("FALLBACK ANSWER")]);

		await assert.rejects(completeWithFallback(primary, fallbackOf(primary, fallback), {}, settings({ retryMax: 2 })), /prompt blocked/);
		assert.equal(fallback.calls.length, 0);
	});

	it("a provider failure that merely mentions a filter or safety is not a refusal", async () => {
		for (const message of [
			"503: The safety checker is temporarily unavailable",
			'429 {"error":"content_filter_service_busy"}',
			"429: The model refused to complete the request",
		]) {
			const primary = scripted("primary", [providerError(message), providerError(message)]);

			await assert.rejects(completeWithFallback(primary, null, {}, settings({ retryMax: 1 })), (err: Error) => err.message === message);
			assert.equal(primary.calls.length, 2, message);
		}
	});

	it("a value that is not an Error is never a refusal", () => {
		assert.equal(isRefusal("content_filter"), false);
		assert.equal(isRefusal(null), false);
	});
});

describe("vision-failover: thrown and resolved failures are classified alike", () => {
	it("retries a thrown error whose message starts with a status, like the resolved one", async () => {
		const thrown = scripted("primary", [new Error("503: upstream capacity full")]);
		await assert.rejects(completeWithFallback(thrown, null, {}, settings({ retryMax: 1 })));
		assert.equal(thrown.calls.length, 2);

		const resolved = scripted("primary", [providerError("503: upstream capacity full")]);
		await assert.rejects(completeWithFallback(resolved, null, {}, settings({ retryMax: 1 })));
		assert.equal(resolved.calls.length, 2);
	});

	it("leaves an error untouched that has a status of its own or no leading one", () => {
		const ownStatus = Object.assign(new Error("401: bad key"), { status: 401 });
		const ownStatusCode = Object.assign(new Error("401: bad key"), { statusCode: 401 });
		const noNumber = new Error("fetch failed");
		const notAStatus = new Error("500 images could not be decoded");
		assert.equal(withLeadingStatus(ownStatus), ownStatus);
		assert.equal(withLeadingStatus(ownStatusCode), ownStatusCode);
		assert.equal(withLeadingStatus(noNumber), noNumber);
		assert.equal(withLeadingStatus(notAStatus), notAStatus);
		assert.equal(withLeadingStatus("provider exploded"), "provider exploded");
	});

	it("tags an error whose own status is not a number the classification can read", () => {
		for (const own of [undefined, null, "503"]) {
			const tagged = withLeadingStatus(Object.assign(new Error("503: x"), { status: own })) as Error & { status?: number };
			assert.equal(statusOf(tagged), 503);
		}
	});

	it("tags a wrapped error with the status and keeps name, cause and extra properties", () => {
		const original = Object.assign(new Error('429: {"type":"rate_limit_error"}'), { code: "rate_limit" });
		const tagged = withLeadingStatus(original) as Error & { status?: number; code?: string; cause?: unknown };

		assert.equal(statusOf(tagged), 429);
		assert.equal(tagged.name, "Error");
		assert.equal(tagged.code, "rate_limit");
		assert.equal(tagged.cause, original);
	});
});

describe("vision-failover: pickFallbackModel gates", () => {
	const imageModel = { id: "m2", input: ["text", "image"] as const };
	const textOnlyModel = { id: "m9", input: ["text"] as const };
	const primary = { provider: "primary", modelId: "m1" };
	const config = (over: Partial<{ fallbackProvider?: string; fallbackModelId: string }> = {}) => ({
		fallbackProvider: "fb",
		fallbackModelId: "m2",
		...over,
	});
	const find = (model: { id: string; input: readonly string[] } = imageModel) => (provider: string, modelId: string) =>
		provider === "fb" && modelId === model.id ? model : undefined;

	it("accepts a configured, consented, image-capable fallback", () => {
		const choice = pickFallbackModel(config(), primary, () => true, find());

		assert.deepEqual(choice, { provider: "fb", modelId: "m2", model: imageModel });
	});

	it("is null without a configured fallback", () => {
		assert.equal(pickFallbackModel({ fallbackModelId: "m2" }, primary, () => true, find()), null);
		assert.equal(pickFallbackModel({ fallbackProvider: "fb" }, primary, () => true, find()), null);
	});

	it("is null when the fallback is the primary itself", () => {
		assert.equal(pickFallbackModel(config(), { provider: "fb", modelId: "m2" }, () => true, find()), null);
	});

	it("is null without data-egress consent, and does not look the model up first", () => {
		let lookups = 0;

		const choice = pickFallbackModel(
			config(),
			primary,
			() => false,
			() => {
				lookups++;
				return imageModel;
			},
		);

		assert.equal(choice, null);
		assert.equal(lookups, 0);
	});

	it("is null when the model is not in the registry", () => {
		assert.equal(pickFallbackModel(config(), primary, () => true, () => undefined), null);
	});

	it("is null when the model has no image input", () => {
		assert.equal(pickFallbackModel(config(), primary, () => true, find(textOnlyModel)), null);
	});
});

describe("vision-failover: errorFromResponse", () => {
	it("keeps the provider message and carries the leading HTTP status", () => {
		const withColon = errorFromResponse(providerError(`429: ${QUOTA_429.slice(4)}`));
		assert.equal(statusOf(withColon), 429);
		assert.match(withColon.message, /^429: /);

		const withSpace = errorFromResponse(providerError(QUOTA_429));
		assert.equal(statusOf(withSpace), 429);
		assert.equal(withSpace.message, QUOTA_429);
	});

	it("leaves the status unset when the message does not start with one", () => {
		const error = errorFromResponse(providerError("fetch failed"));

		assert.equal(statusOf(error), undefined);
		assert.equal(error.message, "fetch failed");
	});

	it("attaches no status to a message that merely starts with a number", () => {
		const error = errorFromResponse(providerError("500 images could not be decoded"));
		assert.equal(statusOf(error), undefined);
		assert.equal(error.message, "500 images could not be decoded");
	});

	it("falls back to a generic message when the response carries none", () => {
		assert.equal(errorFromResponse(message("error")).message, "vision model stopped with an error");
	});
});
