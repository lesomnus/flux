import type { IncomingMessage, ServerResponse } from 'node:http';
import { signUserToken, type UserRole, type UserTokenOptions } from '@lesomnus/flux-server';

export interface SiteUser {
	id: string;
	name: string;
	/** Whether the site has them write announcements. */
	staff: boolean;
}

/**
 * `app.get('/api/flux-token', userTokenRoute(...))`: answers who is signed in with
 * a token for flux. It takes what Node's own server gives, so it fits Express too.
 * `userOf` is the site's: it looks at the request's cookie or whatever it signs in with.
 */
export function userTokenRoute<Req extends IncomingMessage>(
	key: Pick<UserTokenOptions, 'key' | 'kid' | 'alg'>,
	userOf: (req: Req) => SiteUser | null | Promise<SiteUser | null>,
) {
	return async (req: Req, res: ServerResponse): Promise<void> => {
		// It is about whoever asks, and good for a few minutes.
		res.setHeader('Cache-Control', 'no-store');
		try {
			const user = await userOf(req);
			if (!user) return void res.writeHead(401).end();
			const roles: UserRole[] = user.staff ? ['writer'] : [];
			const token = signUserToken({ ...key, sub: user.id, name: user.name, roles });
			res.writeHead(200, { 'Content-Type': 'text/plain' }).end(token);
		} catch (e) {
			console.error('no flux token was made', e);
			res.writeHead(500).end();
		}
	};
}
