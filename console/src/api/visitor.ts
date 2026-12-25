// A visitor of a board, as far as trying it out needs one: sections 2 and 5 of
// docs/protocol.md. A site uses `@lesomnus/flux` for this.

import { t } from '../i18n/index.ts';
import { type Event, refusal } from './admin.ts';
import { Failure } from './failure.ts';

/** Sends one message to a room as an anonymous visitor, who is the same for the same seed. */
export async function sendAsVisitor(url: string, { board, room, seed, name, body }: { board: string; room: string; seed: string; name: string; body: string }): Promise<Event> {
	const base = `${url.replace(/\/+$/, '')}/v1`;
	const post = async (path: string, what: unknown, token?: string) => {
		let res: Response;
		try {
			res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(what), credentials: 'omit' });
		} catch {
			throw new Failure('network', t.errors.message(url));
		}
		if (!res.ok) throw await refusal(res);
		return res.json();
	};
	const { token } = (await post('/session', { board, seed, name })) as { token: string };
	const path = `/boards/${encodeURIComponent(board)}/rooms/${encodeURIComponent(room)}/events`;
	return ((await post(path, { id: crypto.randomUUID(), type: 'm.message', body }, token)) as { event: Event }).event;
}
