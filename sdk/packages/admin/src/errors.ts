/**
 * What went wrong. Those up to `unavailable` are the server's own codes; the
 * rest are made here.
 *
 * - `unauthenticated`: the server does not know the credential.
 * - `forbidden`: it does, and its role does not suffice.
 * - `not_found`: it is not there, or it is another tenant's.
 * - `network`: no answer came. A change may have been made all the same.
 * - `aborted`: the caller's `AbortSignal` fired.
 */
export type FluxAdminErrorCode =
	| 'invalid'
	| 'unauthenticated'
	| 'forbidden'
	| 'not_found'
	| 'already'
	| 'too_large'
	| 'rate_limited'
	| 'unavailable'
	| 'network'
	| 'aborted';

/** Every error this package rejects with. Tell them apart by `code`. */
export class FluxAdminError extends Error {
	override readonly name = 'FluxAdminError';
	readonly code: FluxAdminErrorCode;
	/** The HTTP status, when there was an answer. */
	readonly status: number | undefined;

	/** How long the server asked to wait, in milliseconds, when it said so. */
	readonly retryAfter: number | undefined;

	constructor(code: FluxAdminErrorCode, message: string, options: { status?: number; retryAfter?: number; cause?: unknown } = {}) {
		super(message, options.cause === undefined ? undefined : { cause: options.cause });
		this.code = code;
		this.status = options.status;
		this.retryAfter = options.retryAfter;
	}

	/** Whether the same call may succeed later without anything being changed. */
	get retryable(): boolean {
		return this.code === 'network' || this.code === 'unavailable' || this.code === 'rate_limited';
	}
}

/** Whether `e` is a {@link FluxAdminError}, and one of `code` when that is given. */
export function isFluxAdminError(e: unknown, code?: FluxAdminErrorCode): e is FluxAdminError {
	return e instanceof FluxAdminError && (code === undefined || e.code === code);
}

const byStatus: Record<number, FluxAdminErrorCode> = {
	400: 'invalid',
	401: 'unauthenticated',
	403: 'forbidden',
	404: 'not_found',
	409: 'already',
	413: 'too_large',
	429: 'rate_limited',
	503: 'unavailable',
};
const codes = new Set<unknown>(Object.values(byStatus));

/** @internal */
export function answered(status: number, body: unknown): FluxAdminError {
	const e = (body as { error?: { code?: unknown; message?: unknown; retry_after?: unknown } } | null | undefined)?.error;
	const code = codes.has(e?.code)
		? (e!.code as FluxAdminErrorCode)
		: (byStatus[status] ?? (status >= 500 ? 'unavailable' : 'invalid'));
	return new FluxAdminError(code, typeof e?.message === 'string' && e.message ? e.message : `HTTP ${status}`, {
		status,
		...(Number(e?.retry_after) > 0 ? { retryAfter: Number(e?.retry_after) * 1000 } : {}),
	});
}
