/**
 * What went wrong. Those up to `unavailable` are the protocol's own codes; the
 * rest are made by the SDK.
 *
 * - `muted`: staff let the participant write nothing here, `until` some time.
 * - `banned`: the same, and the participant gets no session or live updates either.
 * - `restricted`: the site takes nothing from anybody for now, and it is not the writer's doing. `reason` has why.
 * - `not_member`: the room is for its members, and the visitor is not one, or not any more. A room that
 *   nobody made says the same where its name begins with `~`.
 * - `network`: no answer came: the connection failed or timed out.
 * - `aborted`: the caller's `AbortSignal` fired.
 * - `closed`: the client was closed with `flux.close()`, or the subscription was closed before it was `ready`.
 */
export type FluxErrorCode =
	| 'invalid'
	| 'unauthenticated'
	| 'forbidden'
	| 'banned'
	| 'muted'
	| 'restricted'
	| 'not_member'
	| 'not_found'
	| 'already'
	| 'too_large'
	| 'rate_limited'
	| 'unavailable'
	| 'network'
	| 'aborted'
	| 'closed';

/**
 * Why a message was refused for what it says or carries, or a reaction (`reaction_not_allowed`). A later server may have
 * more of these. `newcomer_link`: who wrote for the first time a moment ago may not post links yet. `rejected`: the
 * site's own check took it not, and the error's `message` is what the site says about it, for the visitor to read. The SDK makes `file_size`, `file_count` and `file_empty` itself.
 */
export type RefusalReason =
	| 'blocked_word'
	| 'too_many_links'
	| 'repeated'
	| 'file_type'
	| 'file_size'
	| 'file_count'
	| 'file_empty'
	| 'not_uploaded'
	| 'reaction_not_allowed'
	| 'newcomer_link'
	| 'rejected'
	| (string & {});

/**
 * Why nobody can write, with the code `restricted`: `billing` is that the site's bill was not
 * paid. That is for the site to know and not for its visitors. A later server may have more.
 */
export type RestrictedReason = 'billing' | (string & {});

/**
 * Why somebody has to wait, with the code `rate_limited`: `slow_mode` is the time between two messages of
 * one participant, `daily` how many they may write in 24 hours. `retryAfter` says how long. Without a
 * reason it is that too much came at once, and the SDK tried again before it said so.
 */
export type WaitReason = 'slow_mode' | 'daily';

/**
 * What an anonymous visitor did not prove, with the code `forbidden`: `challenge` when nothing was given,
 * since the client has no `captcha` or it failed; `proof`, with the code `invalid`, when it was wrong.
 */
export type ProofReason = 'challenge' | 'proof';

interface FluxErrorDetails {
	status?: number;
	retryAfter?: number;
	eventId?: string;
	until?: string;
	reason?: RefusalReason | RestrictedReason | WaitReason | ProofReason;
}

/** Every error the SDK rejects with. Tell them apart by `code`. */
export class FluxError extends Error {
	override readonly name = 'FluxError';
	readonly code: FluxErrorCode;
	/** The HTTP status, when the error came as an HTTP answer. */
	readonly status: number | undefined;
	/** How long the server asked to wait, in milliseconds, when it said so. */
	readonly retryAfter: number | undefined;
	/** With `muted` and `banned`, when that ends, RFC 3339; undefined when it does not end by itself. */
	readonly until: string | undefined;
	/** With `already`, the id of the reaction that is there. */
	readonly eventId: string | undefined;
	/** With `invalid`, that a message was refused for what it says or carries, and why; with `too_large`, what of a file was; with `restricted`, a {@link RestrictedReason}; with `rate_limited`, a {@link WaitReason}; with `forbidden`, a {@link ProofReason}. */
	readonly reason: RefusalReason | RestrictedReason | WaitReason | ProofReason | undefined;

	constructor(
		code: FluxErrorCode,
		message: string,
		options: FluxErrorDetails & { cause?: unknown } = {},
	) {
		super(message, options.cause === undefined ? undefined : { cause: options.cause });
		this.code = code;
		this.status = options.status;
		this.retryAfter = options.retryAfter;
		this.eventId = options.eventId;
		this.until = options.until;
		this.reason = options.reason;
	}

	/** Whether the same call may succeed later without anything being changed. */
	get retryable(): boolean {
		return this.code === 'network' || this.code === 'unavailable' || this.code === 'rate_limited';
	}
}

/** @internal A pause that is the visitor's own, to be counted down and not waited out in silence. */
export const isPaced = (e: FluxError): boolean => e.code === 'rate_limited' && (e.reason === 'slow_mode' || e.reason === 'daily');

/** Whether `e` is a {@link FluxError}, and one of `code` when that is given. */
export function isFluxError(e: unknown, code?: FluxErrorCode): e is FluxError {
	return e instanceof FluxError && (code === undefined || e.code === code);
}

const wireCodes = new Set<string>([
	'invalid',
	'unauthenticated',
	'forbidden',
	'banned',
	'muted',
	'restricted',
	'not_member',
	'not_found',
	'already',
	'too_large',
	'rate_limited',
	'unavailable',
]);

/** @internal An error as a socket frame or an HTTP body carries it. */
export interface WireError {
	code?: unknown;
	message?: unknown;
	event_id?: unknown;
	retry_after?: unknown;
	until?: unknown;
	reason?: unknown;
}

/** @internal */
export function wireError(w: WireError | undefined, options: { status?: number; retryAfter?: number } = {}): FluxError {
	const { code, message } = w ?? {};
	const after = Number(w?.retry_after);
	const known =
		typeof code === 'string' && wireCodes.has(code)
			? (code as FluxErrorCode)
			: codeOfStatus(options.status ?? 500);
	return new FluxError(known, typeof message === 'string' && message ? message : known, {
		...options,
		...(after > 0 ? { retryAfter: after * 1000 } : {}),
		...(typeof w?.event_id === 'string' ? { eventId: w.event_id } : {}),
		...(typeof w?.until === 'string' ? { until: w.until } : {}),
		...(typeof w?.reason === 'string' ? { reason: w.reason } : {}),
	});
}

function codeOfStatus(status: number): FluxErrorCode {
	switch (status) {
		case 401:
			return 'unauthenticated';
		case 403:
			return 'forbidden';
		case 404:
			return 'not_found';
		case 409:
			return 'already';
		case 413:
			return 'too_large';
		case 429:
			return 'rate_limited';
		default:
			return status >= 500 ? 'unavailable' : 'invalid';
	}
}

/** @internal */
export function asFluxError(e: unknown): FluxError {
	if (e instanceof FluxError) return e;
	return new FluxError('network', e instanceof Error ? e.message : String(e), { cause: e });
}
