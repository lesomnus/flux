import { createHmac, randomUUID } from 'node:crypto';
import { FakeServer } from './server.ts';

/** The server a suite runs against. */
export interface TestTarget {
	url: string;
	/** Set when it is the fake: only it can be made to misbehave or to forget. */
	fake: FakeServer | null;
	/** Anybody writes and reacts; typing and presence are on. */
	chat: string;
	/** Anybody writes and reacts; reads need no token. */
	comments: string;
	/** `write: writers`, `react: anyone`. */
	news: string;
	/** Every message waits for staff. */
	held: string;
	/**
	 * Messages with links wait, more than 2 are refused, as is a text sent more than
	 * twice, and 2 reports hide a message.
	 */
	strict: string;
	/** Anybody attaches up to 3 files of 100,000 bytes, pictures and `text/plain`. Reads need a session. */
	files: string;
	/** Anybody writes, and it may be searched. */
	search: string;
	/** Anybody writes, and may follow rooms and register browsers; writing follows. */
	notified: string;
	/** Markdown with images, 3 previews, polls by anyone, and any reaction. Reads need no token. */
	rich: string;
	/** The only reactions are 👍 and the board's own emoji; its polls are for users to vote in. */
	picky: string;
	/** Anybody makes rooms for members, two of their own at most, and conversations of up to 3; staff read all of them. It has a list of rooms, shows the site's ids of its users, and tells who is here, but for who hides. */
	circle: string;
	/** Users write, and moderators alone pin. Reads need no token. */
	pinned: string;
	/** Rooms are for members unless they say otherwise. Users begin conversations with whom they share a room. */
	closed: string;
	/** Anybody writes, and rooms tell who is in them: nobody can hide. */
	watched: string;
	/** Anonymous visitors do proof of work of 10 bits. They attach files. */
	pow: string;
	/** Anonymous visitors solve a captcha of `turnstile` with the site key `site`, whose service nobody can reach on a real server. */
	captcha: string;
	/** Slow mode of 2 seconds, and 3 messages a day. */
	slow: string;
	/** Anonymous visitors post no links, and a text of theirs waits when the second one sends it. */
	guarded: string;
	/** Signs a user token the server accepts. */
	userToken(sub: string, claims?: { name?: string; roles?: string[]; rooms?: string[] }): string;
	/** The same, with a key that is for `pinned` and for boards that begin with `ne` alone. */
	limitedToken(sub: string): string;
	/** Credentials of the administration API; null for the fake, which has none. `limited` is an admin of `held` and of boards that begin with `s` alone. */
	staff: { admin: string; moderator: string; limited: string; operator: string; tenant: string } | null;
	stop(): Promise<void>;
}

/**
 * Starts the fake, or points at a running server when `FLUX_TEST_URL` is set.
 * That server needs three boards of one tenant, named by `FLUX_TEST_BOARD_CHAT`,
 * `FLUX_TEST_BOARD_COMMENTS` and `FLUX_TEST_BOARD_NEWS` (by default `chat`,
 * `comments` and `news`) and set up as {@link TestTarget} says, and an HS256 key
 * `FLUX_TEST_KEY_ID` (`test`) with the secret `FLUX_TEST_KEY_SECRET`, taken as
 * its UTF-8 bytes. Its anonymity must be `tenant` or `board`. For the tests of the
 * administration API, of moderation, of files and of keys, it has the rest of
 * `test-server/directory.yaml`.
 */
export async function startTarget(): Promise<TestTarget> {
	const env = process.env;
	const kid = env['FLUX_TEST_KEY_ID'] ?? 'test';
	const secret = env['FLUX_TEST_KEY_SECRET'] ?? 'a secret for tests, 32 bytes long';
	const names = {
		chat: env['FLUX_TEST_BOARD_CHAT'] ?? 'chat',
		comments: env['FLUX_TEST_BOARD_COMMENTS'] ?? 'comments',
		news: env['FLUX_TEST_BOARD_NEWS'] ?? 'news',
		held: 'held',
		strict: 'strict',
		files: 'files',
		search: 'search',
		notified: 'notified',
		rich: 'rich',
		picky: 'picky',
		circle: 'circle',
		pinned: 'pinned',
		closed: 'closed',
		watched: 'watched',
		pow: 'pow',
		captcha: 'captcha',
		slow: 'slow',
		guarded: 'guarded',
	};
	const userToken: TestTarget['userToken'] = (sub, claims = {}) =>
		signUserToken(kid, secret, { sub, exp: Math.floor(Date.now() / 1000) + 600, ...claims });

	const limited = 'another secret for tests, 32 bytes';
	const limitedToken: TestTarget['limitedToken'] = (sub) => signUserToken('test-limited', limited, { sub, exp: Math.floor(Date.now() / 1000) + 600 });

	const url = env['FLUX_TEST_URL'];
	const staff = {
		admin: 'only-for-tests-staff-admin-token',
		moderator: 'only-for-tests-staff-moderator-token',
		limited: 'only-for-tests-staff-limited-token',
		operator: 'only-for-tests-operator-token-0123',
		tenant: 'sdk',
	};
	if (url) return { url, fake: null, ...names, userToken, limitedToken, staff, stop: async () => {} };

	const fake = await new FakeServer({
		boards: [
			{ id: names.chat, preset: 'chat', roomList: true },
			{ id: names.comments, preset: 'comments', publicRead: true },
			{ id: names.news, preset: 'comments', write: 'writers' },
			{ id: names.search, preset: 'chat', search: true },
			{ id: names.notified, preset: 'chat', notifications: { autoFollow: true } },
			{ id: names.rich, preset: 'chat', publicRead: true, content: { format: 'markdown', images: true, previews: 3, polls: { create: 'anyone', vote: 'anyone' } } },
			{ id: names.picky, preset: 'chat', content: { polls: { create: 'anyone', vote: 'users' }, reactions: ['👍', ':*:'] } },
			{ id: names.circle, preset: 'chat', roomList: true, search: true, userIds: true, presenceList: 'optional', memberRooms: { create: 'anyone', max: 2 }, direct: { from: 'users', anonymous: true, maxPeople: 3, staff: 'all' } },
			{ id: names.pinned, preset: 'chat', publicRead: true, write: 'users', pin: 'moderators' },
			{ id: names.closed, preset: 'chat', publicRead: true, access: 'members', direct: { from: 'shared' } },
			{ id: names.watched, preset: 'chat', presenceList: 'required' },
			{ id: names.pow, preset: 'chat', files: { upload: 'anyone' }, guard: { challenge: { kind: 'pow', difficulty: 10 } } },
			{ id: names.captcha, preset: 'chat', guard: { challenge: { kind: 'captcha', provider: 'turnstile', siteKey: 'site' } } },
			{ id: names.slow, preset: 'chat', guard: { slowMode: 2, dailyMessages: 3 } },
			{ id: names.guarded, preset: 'chat', guard: { newcomers: { anonymous: true, links: 'reject' }, flood: 2 } },
			{ id: names.held, preset: 'comments', moderation: { mode: 'hold_all' } },
			{ id: names.strict, preset: 'chat', moderation: { mode: 'hold_links', hideAfter: 2, maxLinks: 2, repeat: 2 } },
			{
				id: names.files,
				preset: 'chat',
				files: { maxBytes: 100_000, maxCount: 3, types: ['image/*', 'text/plain'], upload: 'anyone' },
			},
		],
		keys: { [kid]: secret, 'test-limited': { secret: limited, boards: [names.pinned, 'ne*'] } },
	}).start();
	return { url: fake.url, fake, ...names, userToken, limitedToken, staff: null, stop: () => fake.stop() };
}

export function signUserToken(kid: string, secret: string, claims: object): string {
	const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
	const head = `${enc({ alg: 'HS256', typ: 'JWT', kid })}.${enc(claims)}`;
	return `${head}.${createHmac('sha256', secret).update(head).digest('base64url')}`;
}

/** A room name no other test uses. */
export function freshRoom(prefix = 'room'): string {
	return `${prefix}/${randomUUID()}`;
}

/** Waits until `check` returns something other than false, null and undefined, and gives it. */
export async function until<T>(
	check: () => T | false | null | undefined,
	what = 'the condition',
	timeout = 8_000,
): Promise<T> {
	const end = Date.now() + timeout;
	for (;;) {
		const v = check();
		if (v !== false && v !== null && v !== undefined) return v;
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 5));
	}
}
