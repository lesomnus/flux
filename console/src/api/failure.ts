import { Code, ConnectError } from '@connectrpc/connect';
import { isFluxAdminError } from '@lesomnus/flux-admin';
import { t } from '../i18n/index.ts';

/** What went wrong, by the code whoever refused it gave. */
export class Failure extends Error {
	readonly code: string;
	/** Whether the message is what a server said, which is in English, or this page's own. */
	readonly server: boolean;

	constructor(code: string, message: string, server = false, cause?: unknown) {
		super(message, { cause });
		this.name = 'Failure';
		this.code = code;
		this.server = server;
	}
}

/** Any error as a {@link Failure}: `not_found`, `permission_denied`, `network`, ... */
export function failure(e: unknown): Failure {
	if (e instanceof Failure) return e;
	if (isFluxAdminError(e)) {
		// What the page's own `fetch` said of it.
		if (e.cause instanceof Failure) return e.cause;
		// An answer without a message of the server's own is not from it.
		if (e.status !== undefined && e.message === `HTTP ${e.status}`) return new Failure(`http_${e.status}`, t.errors.notMessage);
		return new Failure(e.code, e.message, e.status !== undefined);
	}
	if (e instanceof ConnectError) {
		// A call that never arrived is `unknown`, with what fetch threw as its cause.
		if (e.cause instanceof TypeError) return new Failure('network', t.errors.control);
		return new Failure(snake(Code[e.code] ?? 'Unknown'), e.rawMessage, true);
	}
	return new Failure('unknown', e instanceof Error ? e.message : String(e));
}

function snake(name: string): string {
	return name.replace(/(?<=[a-z])[A-Z]/g, (c) => `_${c}`).toLowerCase();
}
