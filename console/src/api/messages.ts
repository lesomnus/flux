import { createFluxAdmin, type FluxAdmin } from '@lesomnus/flux-admin';
import { t } from '../i18n/index.ts';
import { Failure } from './failure.ts';

/** The administration of the message server at `url`, with failures that say which server did not answer. */
export function messageServer(url: string, token: string | ((refused?: string) => Promise<string>), send: typeof fetch = (...a) => globalThis.fetch(...a)): FluxAdmin {
	return createFluxAdmin({
		url,
		token,
		// Whoever looks at the page has a button to try again.
		retries: 0,
		fetch: (...a) =>
			send(...a).catch((e: unknown) => {
				throw new Failure('network', t.errors.message(url), false, e);
			}),
	});
}
