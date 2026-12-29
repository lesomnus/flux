// @vitest-environment jsdom
import { createFlux, type Flux, type FluxOptions } from '@lesomnus/flux';
import {
	FluxProvider,
	useAround,
	useBlocks,
	useCount,
	useDirects,
	useEmoji,
	useFollow,
	useNotificationPrefs,
	useFileUrl,
	useMembers,
	useMentions,
	useReport,
	useRooms,
	useSearch,
	useUnread,
	useMessages,
	usePoll,
	usePresence,
	usePresent,
	useReactors,
	useRoom,
	useSend,
	useSession,
	useTimeline,
	useTyping,
	useUpload,
} from '@lesomnus/flux-react';
import { FaultyNet, freshRoom, startTarget, type TestTarget } from '@lesomnus/flux-testing';
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { type ReactNode, StrictMode } from 'react';
import { renderToString } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

let target: TestTarget;
const open: Flux[] = [];
beforeAll(async () => {
	target = await startTarget();
	// Vitest's own cannot read what jsdom calls a Blob.
	URL.createObjectURL = () => 'blob:preview';
	URL.revokeObjectURL = () => {};
});
afterEach(() => {
	cleanup();
	for (const f of open.splice(0)) f.close();
});
afterAll(() => target?.stop());

function client(o: Partial<FluxOptions> = {}) {
	const net = new FaultyNet();
	const flux = createFlux({
		url: target.url,
		board: target.chat,
		seed: crypto.randomUUID(),
		fetch: net.fetch,
		// jsdom brings a WebSocket of its own; the one of `ws` shows that any does.
		WebSocket,
		retryDelay: 10,
		sendAttempts: 2,
		...o,
	});
	open.push(flux);
	const wrapper = ({ children }: { children: ReactNode }) => (
		<StrictMode>
			<FluxProvider flux={flux}>{children}</FluxProvider>
		</StrictMode>
	);
	return { flux, net, wrapper };
}
const text = (ms: readonly { body: string }[]) => ms.map((m) => m.body);

it('useMessages reads, pages, and shows what useSend wrote, without a socket', async () => {
	const name = freshRoom();
	const other = client().flux.room(name);
	for (let i = 0; i < 3; i++) await other.send(`${i}`);

	const { flux, wrapper } = client();
	const { result } = renderHook(() => ({ list: useMessages(name, { limit: 2 }), out: useSend(name) }), { wrapper });
	expect(result.current.list.loading).toBe(true);
	await waitFor(() => expect(text(result.current.list.messages)).toEqual(['2', '1']));
	await act(() => result.current.list.loadMore());
	expect(text(result.current.list.messages)).toEqual(['2', '1', '0']);
	expect(result.current.list.hasMore).toBe(false);

	await act(() => result.current.out.send('mine'));
	expect(text(result.current.list.messages)).toEqual(['mine', '2', '1', '0']);
	await act(() => result.current.out.toggleReaction(result.current.list.messages[1]!, '👍'));
	expect(result.current.list.messages[1]).toMatchObject({ reactions: { '👍': 1 }, myReactions: ['👍'] });
	expect(flux.connection.getSnapshot().status).toBe('idle');
});

it('useMessages with live counts what others write, and shows it when asked', async () => {
	const name = freshRoom();
	const other = client().flux.room(name);
	const root = await other.send('root');
	const { flux, wrapper } = client({ socket: { linger: 20 } });
	const { result, unmount } = renderHook(() => useMessages(name, { live: true }), { wrapper });
	await waitFor(() => expect(flux.room(name).timeline.getSnapshot().status).toBe('live'));
	await act(async () => {
		await other.send('new');
		await other.react(root, '👍');
	});
	await waitFor(() => expect(result.current).toMatchObject({ waiting: 1, messages: [{ body: 'root', score: 1 }] }));
	await act(async () => void result.current.showNew());
	expect(text(result.current.messages)).toEqual(['new', 'root']);
	expect(result.current.waiting).toBe(0);
	unmount();
	await waitFor(() => expect(flux.connection.getSnapshot().status).toBe('idle'));
});

it('useMessages reads anew when the order or the room changes', async () => {
	const [one, two] = [freshRoom(), freshRoom()];
	const { flux, wrapper } = client();
	await flux.room(one).send('a');
	await flux.room(one).send('b');
	await flux.room(two).send('c');
	const { result, rerender } = renderHook(
		(p: { name: string; order: 'new' | 'old' }) => useMessages(p.name, { order: p.order }),
		{ wrapper, initialProps: { name: one, order: 'new' } },
	);
	await waitFor(() => expect(text(result.current.messages)).toEqual(['b', 'a']));
	rerender({ name: one, order: 'old' });
	await waitFor(() => expect(text(result.current.messages)).toEqual(['a', 'b']));
	rerender({ name: two, order: 'old' });
	await waitFor(() => expect(text(result.current.messages)).toEqual(['c']));
});

it('useTimeline follows the room while mounted, and filters threads', async () => {
	const name = freshRoom();
	const other = client().flux.room(name);
	const root = await other.send('root');
	const { flux, wrapper } = client({ socket: { linger: 20 } });
	const { result, unmount } = renderHook(
		() => ({ all: useTimeline(name), top: useTimeline(name, { thread: null }), sub: useTimeline(name, { thread: root.id }) }),
		{ wrapper },
	);
	await waitFor(() => expect(result.current.all.status).toBe('live'));
	await act(async () => void (await other.send({ body: 'reply', thread: root.id })));
	await waitFor(() => expect(text(result.current.all.messages)).toEqual(['root', 'reply']));
	expect(text(result.current.top.messages)).toEqual(['root']);
	expect(result.current.top.messages[0]!.replyCount).toBe(1);
	expect(text(result.current.sub.messages)).toEqual(['reply']);
	unmount();
	await waitFor(() => expect(flux.connection.getSnapshot().status).toBe('idle'));
});

it('useSend proves what the board asks for, and counts slow mode down', async () => {
	const { wrapper } = client({ board: target.pow });
	const seen = new Set<string>();
	const { result } = renderHook(() => {
		const out = useSend('proven');
		seen.add(out.proof.status);
		return out;
	}, { wrapper });
	await act(async () => expect(await result.current.send('hello')).toBeTruthy());
	expect(seen).toContain('working');
	expect(result.current).toMatchObject({ proof: { status: 'none' }, wait: 0 });

	const slow = client({ board: target.slow });
	const name = freshRoom();
	const second = renderHook(() => ({ out: useSend(name), room: useRoom(name) }), { wrapper: slow.wrapper });
	await waitFor(() => expect(second.result.current.room.info?.slowMode).toBe(2));
	await act(() => second.result.current.out.send('one'));
	expect(second.result.current.out.wait).toBe(2);
	await act(() => second.result.current.out.send('two'));
	expect(second.result.current.out.error).toMatchObject({ code: 'rate_limited', reason: 'slow_mode' });
	await waitFor(() => expect(second.result.current.out.wait).toBe(0), { timeout: 4_000 });
});

it('useSend reports a failure instead of rejecting, and retries', async () => {
	const name = freshRoom();
	const { net, wrapper } = client();
	const { result } = renderHook(() => ({ list: useMessages(name), out: useSend(name) }), { wrapper });
	await waitFor(() => expect(result.current.list.status).toBe('ready'));
	net.onRequest = (m) => (m === 'POST' ? 'before' : 'pass');
	await act(async () => expect(await result.current.out.send('x')).toBeUndefined());
	expect(result.current.out).toMatchObject({ sending: false, error: { code: 'network' } });
	const failed = result.current.list.messages[0]!;
	expect(failed.status).toBe('failed');
	net.onRequest = null;
	await act(() => result.current.out.retry(failed.id));
	expect(result.current.out.error).toBeNull();
	expect(result.current.list.messages).toMatchObject([{ body: 'x', status: 'sent' }]);
});

it('useRoom knows what the policy allows', async () => {
	const name = freshRoom();
	const reader = client({ board: target.news });
	const a = renderHook(() => useRoom(name), { wrapper: reader.wrapper });
	await waitFor(() => expect(a.result.current.info).not.toBeNull());
	expect(a.result.current).toMatchObject({ canWrite: false, canReact: true, error: null });

	const writer = client({ board: target.news, userToken: target.userToken('w', { roles: ['writer'] }) });
	const b = renderHook(() => useRoom(name), { wrapper: writer.wrapper });
	await waitFor(() => expect(b.result.current.canWrite).toBe(true));
});

it('useRoom follows what staff do to the room and to the visitor', async ({ skip }) => {
	const { fake } = target;
	if (!fake) return skip(); // packages/admin/test/real.test.ts has it with the real one
	const name = freshRoom();
	const { flux, wrapper } = client();
	const { result } = renderHook(() => ({ ...useRoom(name, { live: true }), out: useSend(name) }), { wrapper });
	await waitFor(() => expect(result.current).toMatchObject({ canWrite: true, canReact: true, closed: false }));
	await waitFor(() => expect(result.current.room.timeline.getSnapshot().status).toBe('live'));

	act(() => fake.setRoom(target.chat, name, { closed: true }));
	await waitFor(() => expect(result.current).toMatchObject({ canWrite: false, canReact: false, closed: true }));
	act(() => fake.setRoom(target.chat, name, { closed: false, write: 'writers' }));
	await waitFor(() => expect(result.current).toMatchObject({ canWrite: false, canReact: true, closed: false }));
	act(() => fake.setRoom(target.chat, name, { write: null }));
	await waitFor(() => expect(result.current.canWrite).toBe(true));

	const until = new Date(Date.now() + 1_500).toISOString();
	fake.restrict(flux.session.getSnapshot().participant!.id, { code: 'muted', until });
	await act(() => result.current.out.send('x'));
	expect(result.current.out.error).toMatchObject({ code: 'muted', until });
	expect(result.current).toMatchObject({ canWrite: false, restriction: { code: 'muted', until } });
	await waitFor(() => expect(result.current).toMatchObject({ canWrite: true, restriction: null }), { timeout: 4_000 });
});

it('useTyping and usePresence tell of the others', async () => {
	const name = freshRoom();
	const a = client();
	const b = client();
	const hook = () => ({ ...useTyping(name), count: usePresence(name) });
	const one = renderHook(hook, { wrapper: a.wrapper });
	const two = renderHook(hook, { wrapper: b.wrapper });
	await waitFor(() => expect(one.result.current.count).toBe(2));
	act(() => one.result.current.setTyping(true));
	await waitFor(() => expect(two.result.current.typing).toHaveLength(1));
	expect(one.result.current.typing).toHaveLength(0);
	await act(() => a.flux.room(name).send('done'));
	await waitFor(() => expect(two.result.current.typing).toHaveLength(0));

	// The switches of the client are those of its hooks.
	b.flux.typing.receive = false;
	a.flux.typing.send = false;
	act(() => one.result.current.setTyping(true));
	act(() => two.result.current.setTyping(true));
	await waitFor(() => expect(one.result.current.typing).toHaveLength(1));
	expect(two.result.current.typing).toHaveLength(0);
});

it('usePresent tells who is here, but for who hides', async () => {
	const name = freshRoom();
	const as = (sub: string) => client({ board: target.circle, userToken: target.userToken(sub, { name: sub }) });
	const [a, b] = [as('Ann'), as('Bob')];
	const one = renderHook(() => usePresent(name), { wrapper: a.wrapper });
	const two = renderHook(() => usePresent(name), { wrapper: b.wrapper });
	const names = () => one.result.current?.participants.map((p) => p.name).sort();
	await waitFor(() => expect(names()).toEqual(['Ann', 'Bob']));
	b.flux.presence.show = false;
	await waitFor(() => expect(names()).toEqual(['Ann']));
	expect(two.result.current).not.toBeNull();
	act(() => void (b.flux.presence.receive = false));
	expect(two.result.current).toBeNull();
});

it('useSession opens a session and follows a sign-in', async () => {
	let token: string | null = null;
	const { wrapper } = client({ userToken: () => token });
	const { result } = renderHook(() => useSession(), { wrapper });
	await waitFor(() => expect(result.current.status).toBe('open'));
	expect(result.current.participant!.kind).toBe('anon');
	token = target.userToken('grace', { name: 'Grace' });
	await act(() => result.current.renew());
	expect(result.current.participant).toMatchObject({ kind: 'user', name: 'Grace' });
});

it('renders on a server without calling anybody', () => {
	const { net, wrapper: Wrapper } = client();
	const View = () => <p>{useMessages('r').loading ? 'loading' : useTimeline('r').status}</p>;
	expect(renderToString(<Wrapper><View /></Wrapper>)).toBe('<p>loading</p>');
	expect(net.requests).toHaveLength(0);
});

it('takes over what a server rendered', async () => {
	const name = freshRoom();
	await client().flux.room(name).send('hi');
	const View = () => {
		const { info } = useRoom(name);
		const { loading, messages } = useMessages(name);
		return <p>{loading || !info ? 'loading' : text(messages).join()}</p>;
	};
	const { wrapper: Server } = client();
	const { wrapper: Wrapper } = client();
	const container = document.body.appendChild(document.createElement('div'));
	container.innerHTML = renderToString(<Server><View /></Server>);
	const wrong = vi.spyOn(console, 'error');
	render(<Wrapper><View /></Wrapper>, { container, hydrate: true });
	expect(container.textContent).toBe('loading');
	await waitFor(() => expect(container.textContent).toBe('hi'));
	expect(wrong).not.toHaveBeenCalled();
	wrong.mockRestore();
});

it('says so when there is no provider', () => {
	expect(() => renderHook(() => useTimeline('r'))).toThrow(/FluxProvider/);
});

it('useCount: many components make one request', async () => {
	const names = Array.from({ length: 5 }, () => freshRoom());
	await client().flux.room(names[3]!).send('hi');
	const { net, wrapper: Wrapper } = client();
	const Count = ({ name }: { name: string }) => <i>{useCount(name).count?.messages ?? '?'}</i>;
	const { container } = render(<Wrapper>{names.map((n) => <Count key={n} name={n} />)}</Wrapper>);
	await waitFor(() => expect(container.textContent).toBe('00010'));
	expect(net.requests.filter((r) => r.includes('/counts'))).toHaveLength(1);
});

it('useRooms, useUnread and useMentions follow, and useUnread asks on focus', async () => {
	const [one, two] = [freshRoom(), freshRoom()];
	const { flux: other } = client();
	const { flux, wrapper } = client();
	const me = (await flux.open()).participant!.id;
	await flux.room(one).send('mine');
	const heard = vi.fn();
	const { result } = renderHook(
		() => ({ rooms: useRooms({ mine: true }), unread: useUnread({ poll: 60_000 }), mentions: useMentions({ onMention: heard }) }),
		{ wrapper },
	);
	await waitFor(() => expect(result.current.rooms.rooms.map((r) => r.room)).toEqual([one]));
	await waitFor(() => expect(result.current.mentions.loading).toBe(false));
	await waitFor(() => expect(flux.connection.getSnapshot().status).toBe('open'));
	await other.room(two).send({ body: 'you', mentions: [me] });
	await waitFor(() => expect(result.current.mentions.mentions).toMatchObject([{ room: two }]));
	expect(heard).toHaveBeenCalledTimes(1);
	await other.room(one).send('hey');
	expect(result.current.unread.rooms).toEqual([]);
	vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6_000);
	act(() => void window.dispatchEvent(new Event('focus')));
	vi.restoreAllMocks();
	await waitFor(() => expect(result.current.unread.rooms).toMatchObject([{ room: one, unread: 1 }]));
});

it('useSend and useReport say what became of it', async () => {
	const name = freshRoom();
	const { wrapper } = client({ board: target.strict });
	const { result } = renderHook(() => ({ out: useSend(name), report: useReport(name) }), { wrapper });
	await act(() => result.current.out.send('https://a https://b https://c'));
	expect(result.current.out.error).toMatchObject({ code: 'invalid', reason: 'too_many_links' });
	const m = await client({ board: target.strict }).flux.room(name).send('bad');
	await act(() => result.current.report.report(m, 'rude'));
	expect(result.current.report).toMatchObject({ error: null, reporting: false });
	expect(result.current.report.reported.has(m.id)).toBe(true);
	expect(await act(() => result.current.report.report(m))).toBe(false);
	expect(await act(() => result.current.report.report(crypto.randomUUID()))).toBeUndefined();
	expect(result.current.report.error).toMatchObject({ code: 'not_found' });
});

it('useUpload uploads what is picked, and useFileUrl gets another url once', async () => {
	const name = freshRoom();
	const { flux, wrapper } = client({ board: target.files });
	await flux.open();
	const { result } = renderHook(() => useUpload(name), { wrapper });
	expect(result.current.limits).toMatchObject({ maxCount: 3 });
	act(() => result.current.add([new File(['x'], 'a.txt', { type: 'text/plain' }), new File(['x'], 'a.mp4', { type: 'video/mp4' })]));
	await waitFor(() => expect(result.current.uploads.map((u) => u.status)).toEqual(['done', 'failed']));
	expect(result.current.uploads[0]).toMatchObject({ progress: 1, file: { name: 'a.txt' } });
	const e = await act(() => flux.room(name).send({ files: result.current.take() }));
	expect(result.current.uploads).toHaveLength(1);
	await act(async () => result.current.clear());
	expect(result.current).toMatchObject({ uploads: [], failed: false });

	const [file] = e.files;
	const link = renderHook(() => useFileUrl(name, { ...file!, url: 'http://127.0.0.1:1/expired' }), { wrapper });
	expect(link.result.current.url).toContain('expired');
	act(() => link.result.current.onError());
	await waitFor(() => expect(link.result.current.url).toContain(file!.id));
	expect(link.result.current.failed).toBe(false);
	act(() => link.result.current.onError());
	expect(link.result.current.failed).toBe(true);
});

it('useSearch asks when the typing pauses', async () => {
	const name = freshRoom();
	const { flux, wrapper } = client({ board: target.search });
	await flux.room(name).send('hello there');
	const { result, rerender } = renderHook(({ q }) => useSearch(q, { room: name, delay: 30 }), { wrapper, initialProps: { q: '' } });
	expect(result.current.status).toBe('idle');
	for (const q of ['h', 'he', 'hell']) rerender({ q });
	await waitFor(() => expect(result.current.results).toMatchObject([{ room: name, matches: [[0, 4]] }]));
	if (target.fake) expect(target.fake.requests.filter((r) => r.includes(`${encodeURIComponent(name)}/search`))).toHaveLength(1);
	rerender({ q: '' });
	await waitFor(() => expect(result.current).toMatchObject({ status: 'idle', results: [] }));
});

it('useAround shows what is around a message, and nothing without one', async () => {
	const name = freshRoom();
	const { flux, net, wrapper } = client();
	const sent: { id: string; seq: number }[] = [];
	for (let i = 0; i < 9; i++) sent.push(await flux.room(name).send(`${i}`));
	const reads = () => net.requests.filter((r) => r.includes('view=log')).length;
	const { result, rerender } = renderHook(({ at }: { at: number | null }) => useAround(name, at === null ? null : sent[at]!, { limit: 2 }), { wrapper, initialProps: { at: null as number | null } });
	expect(result.current).toMatchObject({ status: 'idle', loading: false, messages: [] });
	expect(reads()).toBe(0);
	rerender({ at: 4 });
	expect(result.current.loading).toBe(true);
	await waitFor(() => expect(text(result.current.messages)).toEqual(['2', '3', '4', '5']));
	expect(result.current).toMatchObject({ status: 'ready', loading: false, atStart: false, atEnd: false });
	expect(reads()).toBe(2);
	await act(() => result.current.loadOlder());
	await act(() => result.current.loadNewer());
	expect(text(result.current.messages)).toEqual(['0', '1', '2', '3', '4', '5', '6', '7']);
	await flux.room(name).redact(sent[8]!);
	rerender({ at: 8 });
	await waitFor(() => expect(result.current).toMatchObject({ status: 'gone', loading: false, messages: [] }));
});

it('useSearch tells nothing to look for from a failure', async () => {
	const name = freshRoom();
	const { flux, wrapper } = client({ board: target.search });
	await flux.room(name).send('hello there');
	const { result, rerender } = renderHook(({ q }) => useSearch(q, { room: name, delay: 1 }), { wrapper, initialProps: { q: 'hello' } });
	await waitFor(() => expect(result.current.results).toHaveLength(1));
	rerender({ q: '"' });
	await waitFor(() => expect(result.current).toMatchObject({ query: '"', status: 'idle', error: null, results: [], hasMore: false }));
	rerender({ q: 'x'.repeat(101) });
	await waitFor(() => expect(result.current).toMatchObject({ status: 'error', error: { code: 'too_large' } }));
	rerender({ q: '"hello' });
	await waitFor(() => expect(result.current).toMatchObject({ status: 'ready', error: null, results: [{ room: name }] }));
});

it('useFollow and useNotificationPrefs show what is, change it, and hide where there is none', async () => {
	const name = freshRoom();
	const { flux, net, wrapper } = client({ board: target.notified });
	const { result } = renderHook(() => ({ follow: useFollow(name), prefs: useNotificationPrefs() }), { wrapper });
	expect(result.current.follow).toMatchObject({ following: null, available: null, loading: true });
	await waitFor(() => expect(result.current.follow).toMatchObject({ following: false, available: true, loading: false }));
	await waitFor(() => expect(result.current.prefs.prefs?.level).toBe('all'));
	await act(() => result.current.follow.setFollowing(true));
	expect(result.current.follow.following).toBe(true);
	expect(await flux.room(name).following()).toBe(true);
	await act(() => result.current.prefs.setLevel('off'));
	expect(result.current.prefs.prefs?.level).toBe('off');

	// A change that fails goes back.
	net.onRequest = () => 'before';
	await act(() => result.current.follow.setFollowing(false));
	expect(result.current.follow).toMatchObject({ following: true, error: { code: 'network' } });
	net.onRequest = null;
	await act(() => result.current.follow.refresh());
	expect(result.current.follow).toMatchObject({ following: true, error: null });

	const none = client();
	const hidden = renderHook(() => useFollow(name), { wrapper: none.wrapper });
	await waitFor(() => expect(hidden.result.current).toMatchObject({ following: null, available: false, loading: false, error: null }));
	expect(none.net.requests.filter((r) => /follow/.test(r))).toEqual([]);
});

it('useNotificationPrefs is read again for somebody else', async () => {
	let user: string | null = null;
	const { flux, wrapper } = client({ board: target.notified, userToken: () => user && target.userToken(user) });
	const { result } = renderHook(() => useNotificationPrefs(), { wrapper });
	await waitFor(() => expect(result.current.prefs).not.toBeNull());
	await act(() => result.current.setLevel('off'));
	user = `u-${crypto.randomUUID()}`;
	await act(async () => void (await flux.renew()));
	await waitFor(() => expect(result.current.prefs?.level).toBe('all'));
});

it('usePoll votes and closes, and useEmoji reads the emoji of the board', async () => {
	const name = freshRoom();
	const other = client({ board: 'rich' }).flux.room(name);
	const { wrapper } = client({ board: 'rich' });
	const hooks = () => {
		const list = useTimeline(name);
		const out = useSend(name);
		const [message] = list.messages;
		return { message, out, room: useRoom(name), emoji: useEmoji() };
	};
	const { result } = renderHook(hooks, { wrapper });
	await act(() => result.current.out.send({ body: 'Lunch?', poll: { options: ['yes', 'no'] } }));
	await waitFor(() => expect(result.current.message?.status).toBe('sent'));
	await waitFor(() => expect(result.current.room.canVote).toBe(true));
	const poll = renderHook(({ m }) => usePoll(name, m), { wrapper, initialProps: { m: result.current.message! } });
	expect(poll.result.current).toMatchObject({ canVote: true, myVote: null, voting: false, poll: { options: ['yes', 'no'] } });
	await act(() => poll.result.current.vote(1));
	await waitFor(() => expect(result.current.message).toMatchObject({ myVote: { options: [1] }, poll: { votes: [0, 1] } }));
	await other.vote(result.current.message!.id, 0);
	await waitFor(() => expect(result.current.message!.poll!.votes).toEqual([1, 1]), { timeout: 8_000 });
	await act(() => poll.result.current.close());
	await waitFor(() => expect(result.current.message!.poll!.closed).toBe(true));
	poll.rerender({ m: result.current.message! });
	expect(poll.result.current.canVote).toBe(false);
	await act(() => poll.result.current.vote(0));
	expect(poll.result.current.error).toMatchObject({ name: 'FluxError' });
	await waitFor(() => expect(result.current.emoji.status).toBe('ready'));
	expect(result.current.emoji.url('no_such')).toBeUndefined();
});

it('useReactors reads who reacted once it is asked, and follows the room', async () => {
	const { flux, net, wrapper } = client();
	const other = client().flux;
	const name = freshRoom();
	const m = await other.room(name).send('hello');
	for (const key of ['👍', '🎉']) await other.room(name).react(m, key);
	const { result, rerender } = renderHook(
		({ enabled }) => ({ messages: useMessages(name, { live: true }), who: useReactors(name, m.id, { key: '👍', limit: 1, enabled }) }),
		{ wrapper, initialProps: { enabled: false } },
	);
	await waitFor(() => expect(result.current.messages.messages).toHaveLength(1));
	expect(result.current.who).toMatchObject({ status: 'idle', loading: false, reactors: [] });
	expect(net.requests.filter((r) => r.includes('/relations'))).toEqual([]);
	rerender({ enabled: true });
	await waitFor(() => expect(result.current.who).toMatchObject({ status: 'ready', hasMore: false }));
	expect(result.current.who.reactors).toMatchObject([{ key: '👍', participant: { id: other.session.getSnapshot().participant!.id } }]);
	await act(async () => void (await flux.room(name).react(m, '👍')));
	await waitFor(() => expect(result.current.who.reactors).toHaveLength(2));
});

it('useDirects, useMembers and useBlocks follow what this page and others do', async () => {
	const user = (name: string) => {
		const sub = `${name}-${crypto.randomUUID()}`;
		return { sub, ...client({ board: target.circle, userToken: target.userToken(sub, { name }) }) };
	};
	const [ann, bob] = [user('Ann'), user('Bob')];
	const { result } = renderHook(() => ({ directs: useDirects(), blocks: useBlocks() }), { wrapper: ann.wrapper });
	await waitFor(() => expect(result.current.directs.status).toBe('ready'));
	expect(result.current.directs.rooms).toEqual([]);
	const me = (await ann.flux.open()).participant!;
	await waitFor(() => expect(ann.flux.connection.getSnapshot().status).toBe('open'));
	const { room } = await bob.flux.openDirect([{ user: ann.sub }]);
	await waitFor(() => expect(result.current.directs.rooms[0]?.room).toBe(room.name), { timeout: 8_000 });
	const him = (await bob.flux.open()).participant!.id;
	expect((await act(() => result.current.directs.open([him]))).room.name).toBe(room.name);

	await act(() => result.current.blocks.block(him));
	expect(result.current.blocks.blocks).toMatchObject([{ id: him, name: 'Bob' }]);
	expect(result.current.blocks.isBlocked(him)).toBe(true);
	await act(() => result.current.blocks.unblock(him));
	expect(result.current.blocks.isBlocked(him)).toBe(false);

	const group = await ann.flux.createRoom({ title: 'Us' });
	const members = renderHook(() => useMembers(group.name), { wrapper: ann.wrapper });
	await waitFor(() => expect(members.result.current.members).toMatchObject([{ id: me.id, role: 'owner' }]));
	await act(async () => void (await members.result.current.add([him])));
	await waitFor(() => expect(members.result.current.members).toHaveLength(2));
	await act(async () => void (await members.result.current.remove(him)));
	await waitFor(() => expect(members.result.current.members).toHaveLength(1));
	const state = renderHook(() => useRoom(group.name), { wrapper: ann.wrapper });
	await act(() => members.result.current.leave());
	await waitFor(() => expect(state.result.current).toMatchObject({ info: null, error: { code: 'not_member' } }));
});
