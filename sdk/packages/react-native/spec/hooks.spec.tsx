import {
	createNativeFlux,
	type Flux,
	FluxProvider,
	type Message,
	useAround,
	useChatList,
	useCommentList,
	useCount,
	useFluxAppState,
	useMentions,
	usePresence,
	useBlocks,
	useDirects,
	useMembers,
	useRooms,
	useSearch,
	useTyping,
	useUnread,
	useUnreadBadge,
} from '@lesomnus/flux-react-native';
import { freshRoom } from '@lesomnus/flux-testing';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import type { ReactNode } from 'react';
import { pause, setup } from './harness.ts';

const t = setup();
const under = (flux: Flux) => ({
	wrapper: ({ children }: { children: ReactNode }) => <FluxProvider flux={flux}>{children}</FluxProvider>,
});
const bodies = (messages: readonly Message[]) => messages.map((m) => m.body);
const scroll = (y: number) => ({ nativeEvent: { contentOffset: { x: 0, y } } }) as never;

describe('useAround', () => {
	it('has what is around a message, and goes on both ways', async () => {
		const { flux } = t.client();
		const name = freshRoom();
		const sent: { id: string; seq: number }[] = [];
		for (let i = 0; i < 9; i++) sent.push(await flux.room(name).send(`m${i}`));
		const { result } = await renderHook(() => useAround(name, sent[4]!, { limit: 2 }), under(flux));
		await waitFor(() => expect(bodies(result.current.messages)).toEqual(['m2', 'm3', 'm4', 'm5']));
		await act(() => result.current.loadOlder());
		await act(() => result.current.loadNewer());
		expect(bodies(result.current.messages)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7']);
	});
});

describe('useChatList', () => {
	it('is for an inverted list: the newest first, older pages at the far end, the same keys', async () => {
		const { flux } = t.client({ timeline: { pageSize: 5 } });
		const name = freshRoom();
		for (let i = 1; i <= 12; i++) await flux.room(name).send(`m${i}`);
		const { result } = await renderHook(() => useChatList(name), under(flux));
		await waitFor(() => expect(bodies(result.current.listProps.data)).toEqual(['m12', 'm11', 'm10', 'm9', 'm8']));
		const { data, keyExtractor } = result.current.listProps;
		const keys = data.map(keyExtractor);

		// The list asks more than once when it is at its end.
		await act(async () => {
			result.current.listProps.onEndReached();
			result.current.listProps.onEndReached();
		});
		await waitFor(() => expect(result.current.listProps.data).toHaveLength(10));
		expect(result.current.listProps.data.slice(0, 5).map(keyExtractor)).toEqual(keys);
		// Rows that did not change are the same objects, for `memo`.
		expect(result.current.listProps.data[0]).toBe(data[0]);
		await act(async () => result.current.listProps.onEndReached());
		await waitFor(() => expect(result.current.listProps.data).toHaveLength(12));
		expect(result.current.hasMore).toBe(false);
	});

	it('keeps the key of a message from the first tap to the server and back', async () => {
		const { flux } = t.client();
		const name = freshRoom();
		const { result } = await renderHook(() => useChatList(name), under(flux));
		await waitFor(() => expect(result.current.status).toBe('live'));
		let sent!: Promise<{ id: string }>;
		await act(async () => void (sent = flux.room(name).send('hello')));
		const { id } = await sent;
		await waitFor(() => expect(result.current.messages[0]?.status).toBe('sent'));
		expect(result.current.listProps.data.map(result.current.listProps.keyExtractor)).toEqual([id]);
	});

	it('counts what came while the reader was further up, and marks read only what was in view', async () => {
		const { flux, app } = t.client();
		const { flux: other } = t.client();
		const name = freshRoom();
		await other.room(name).send('one');
		const { result } = await renderHook(() => useChatList(name), under(flux));
		const read = async () => (await flux.room(name).info()).readSeq;
		await waitFor(async () => expect(await read()).toBe(1));

		await act(async () => result.current.listProps.onScroll(scroll(500)));
		expect(result.current.atNewest).toBe(false);
		await other.room(name).send('two');
		await flux.room(name).send('my own');
		await waitFor(() => expect(result.current.waiting).toBe(1));
		await act(async () => result.current.listProps.onScroll(scroll(0)));
		expect(result.current.waiting).toBe(0);
		await waitFor(async () => expect(await read()).toBe(3));

		await act(async () => app.go('background'));
		await waitFor(() => expect(flux.connection.getSnapshot().status).toBe('waiting'));
		await other.room(name).send('three');
		expect(await read()).toBe(3);
		await act(async () => app.go('active'));
		await waitFor(async () => expect(await read()).toBe(4));
	});
});

it('useCommentList reads pages without a socket, and again on a pull', async () => {
	const { flux } = t.client({ board: t.target.comments, publicRead: true });
	const { flux: other } = t.client({ board: t.target.comments });
	const name = freshRoom();
	for (let i = 1; i <= 5; i++) await other.room(name).send(`c${i}`);
	const { result } = await renderHook(() => useCommentList(name, { limit: 3 }), under(flux));
	await waitFor(() => expect(bodies(result.current.listProps.data)).toEqual(['c5', 'c4', 'c3']));
	await act(async () => result.current.listProps.onEndReached());
	await waitFor(() => expect(result.current.listProps.data).toHaveLength(5));
	await other.room(name).send('c6');
	// The server keeps a public page for up to a second.
	for (let i = 0; i < 20 && result.current.listProps.data[0]?.body !== 'c6'; i++) {
		await act(async () => result.current.listProps.onRefresh());
		await waitFor(() => expect(result.current.listProps.refreshing).toBe(false));
		await pause(100);
	}
	expect(bodies(result.current.listProps.data)[0]).toBe('c6');
	expect(flux.connection.getSnapshot().status).toBe('idle');
});

it('has conversations, members and blocks', async () => {
	const user = (name: string) => {
		const sub = `${name}-${crypto.randomUUID()}`;
		return { sub, ...t.client({ board: t.target.circle, userToken: t.target.userToken(sub, { name }) }) };
	};
	const [ann, bob] = [user('Ann'), user('Bob')];
	const { result } = await renderHook(() => ({ directs: useDirects({ poll: 100 }), blocks: useBlocks() }), under(ann.flux));
	const { room } = await bob.flux.openDirect([{ user: ann.sub }]);
	await room.send('hi');
	await waitFor(() => expect(result.current.directs.rooms[0]).toMatchObject({ room: room.name, unread: 1 }));
	const him = (await bob.flux.open()).participant!.id;
	await act(async () => result.current.blocks.block(him));
	expect(result.current.blocks.isBlocked(him)).toBe(true);
	const members = await renderHook(() => useMembers(room.name), under(ann.flux));
	await waitFor(() => expect(members.result.current.members).toHaveLength(2));
});

it('useUnreadBadge counts rooms, mentions or all', async () => {
	const { flux } = t.client();
	const { flux: other } = t.client();
	const me = (await flux.open()).participant!.id;
	const [a, b] = [freshRoom('a'), freshRoom('b')];
	for (const r of [a, b]) await flux.room(r).send('I am in');
	await other.room(a).send({ body: 'you', mentions: [me] });
	await other.room(a).send('and more');
	const badge = async (of?: 'rooms' | 'mentions' | 'events') =>
		(await renderHook(() => useUnreadBadge({ of, poll: 50 }), under(flux))).result;
	const [rooms, mentions, events] = [await badge(), await badge('mentions'), await badge('events')];
	await waitFor(() => expect([rooms.current, mentions.current, events.current]).toEqual([1, 1, 2]));
	await other.room(b).send('here too');
	await waitFor(() => expect(rooms.current).toBe(2));
	await flux.room(a).markRead((await flux.room(a).info()).headSeq);
	await waitFor(() => expect([rooms.current, mentions.current, events.current]).toEqual([1, 0, 1]));
});

it('useFluxAppState follows the app, the network and the socket', async () => {
	const { flux, app, netInfo } = t.client();
	const { result } = await renderHook(() => useFluxAppState(), under(flux));
	expect(result.current).toMatchObject({ visible: true, online: true, connection: { status: 'idle' } });
	await act(async () => netInfo.go('none'));
	expect(result.current.online).toBe(false);
	await act(async () => app.go('background'));
	await waitFor(() => expect(result.current.visible).toBe(false));
	await act(async () => {
		app.go('active');
		netInfo.go('wifi');
	});
	expect(result.current).toMatchObject({ visible: true, online: true });
});

it('the hooks that no screen below uses work unchanged', async () => {
	const { flux } = t.client();
	const { flux: other } = t.client();
	const name = freshRoom();
	const me = (await flux.open()).participant!.id;
	const heard: string[] = [];
	const { result } = await renderHook(
		() => ({
			count: useCount(name),
			presence: usePresence(name),
			typing: useTyping(name),
			rooms: useRooms({ mine: true, poll: 50 }),
			unread: useUnread({ poll: 50 }),
			mentions: useMentions({ live: true, onMention: (m) => heard.push(m.event.id) }),
		}),
		under(flux),
	);
	await flux.room(name).send('hi');
	const s = other.room(name).subscribe();
	await s.ready;
	other.room(name).setTyping(true);
	await waitFor(() => expect(result.current.typing.typing).toHaveLength(1));
	const { id } = await other.room(name).send({ body: 'you', mentions: [me] });
	await waitFor(() => {
		expect(result.current.count.count?.messages).toBe(2);
		expect(result.current.presence).toBeGreaterThan(0);
		expect(result.current.rooms.rooms.map((r) => r.room)).toContain(name);
		expect(result.current.unread.rooms.map((r) => r.room)).toContain(name);
		expect(result.current.mentions.mentions[0]?.event.id).toBe(id);
	});
	expect(heard).toEqual([id]);
	s.close();

	const { flux: searcher } = t.client({ board: t.target.search });
	await searcher.room(name).send('회의실의자');
	const found = await renderHook(() => useSearch('의자', { room: name, delay: 1 }), under(searcher));
	await waitFor(() => expect(found.result.current.results).toHaveLength(1));
});

it("finds React Native's own AppState", async () => {
	const flux = createNativeFlux({ url: t.target.url, board: t.target.chat, storage: null, random: (b) => crypto.getRandomValues(b) });
	expect((await flux.open()).status).toBe('open');
	flux.close();
});
