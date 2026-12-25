/**
 * What went wrong. The first eight are the protocol's own codes; the rest are
 * made by the SDK.
 *
 * - `network`: no answer came: the connection failed or timed out.
 * - `banned`: the server closed the socket because the participant is banned.
 * - `aborted`: the caller's `AbortSignal` fired.
 * - `closed`: the client was closed with `flux.close()`.
 */
export type FluxErrorCode =
	| 'invalid'
	| 'unauthenticated'
	| 'forbidden'
	| 'not_found'
	| 'already'
	| 'too_large'
	| 'rate_limited'
	| 'unavailable'
	| 'network'
	| 'banned'
	| 'aborted'
	| 'closed';

/** Every error the SDK rejects with. Tell them apart by `code`. */
export class FluxError extends Error {
	override readonly name = 'FluxError';
	readonly code: FluxErrorCode;
	/** The HTTP status, when the error came as an HTTP answer. */
	readonly status: number | undefined;
	/** How long the server asked to wait, in milliseconds, when it said so. */
	readonly retryAfter: number | undefined;

	/** With `already`, the id of the reaction that is there. */
	readonly eventId: string | undefined;

	constructor(
		code: FluxErrorCode,
		message: string,
		options: { status?: number; retryAfter?: number; eventId?: string; cause?: unknown } = {},
	) {
		super(message, options.cause === undefined ? undefined : { cause: options.cause });
		this.code = code;
		this.status = options.status;
		this.retryAfter = options.retryAfter;
		this.eventId = options.eventId;
	}

	/** Whether the same call may succeed later without anything being changed. */
	get retryable(): boolean {
		return this.code === 'network' || this.code === 'unavailable' || this.code === 'rate_limited';
	}
}

/** Whether `e` is a {@link FluxError}, and one of `code` when that is given. */
export function isFluxError(e: unknown, code?: FluxErrorCode): e is FluxError {
	return e instanceof FluxError && (code === undefined || e.code === code);
}

const wireCodes = new Set<string>([
	'invalid',
	'unauthenticated',
	'forbidden',
	'not_found',
	'already',
	'too_large',
	'rate_limited',
	'unavailable',
]);

/** @internal The error for a code a socket frame or an HTTP body carried. */
export function wireError(
	code: unknown,
	message: unknown,
	options: { status?: number; retryAfter?: number; eventId?: string } = {},
): FluxError {
	const known =
		typeof code === 'string' && wireCodes.has(code)
			? (code as FluxErrorCode)
			: codeOfStatus(options.status ?? 500);
	return new FluxError(known, typeof message === 'string' && message ? message : known, options);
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
