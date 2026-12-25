// A file of lines, as an export of flux has them, cut into calls of an import
// ("Moving in" in docs/protocol.md). The command `flux import flux` does the same.

import { type Imported, isFluxAdminError } from '@lesomnus/flux-admin';

/** What a call takes, with room for what is counted differently. */
const mostLines = 1000;
const mostBytes = 4 * 2 ** 20 - 64 * 1024;

interface Line {
	kind?: string;
	board?: string;
	room?: string;
	participant?: { id?: string; user?: string };
	event?: { ts?: string; sender?: { id?: string }; mentions?: string[] };
}

/** A line that is none of an export. */
export class BadLine extends Error {
	readonly line: number;
	constructor(line: number) {
		super(`line ${line} is none of an export`);
		this.line = line;
	}
}

async function* linesOf(file: Blob): AsyncGenerator<{ n: number; text: string; line: Line }> {
	const magic = new Uint8Array(await file.slice(0, 2).arrayBuffer());
	const packed = magic[0] === 0x1f && magic[1] === 0x8b;
	const reader = (packed ? file.stream().pipeThrough(new DecompressionStream('gzip')) : file.stream()).getReader();
	const decoder = new TextDecoder();
	let rest = '';
	let n = 0;
	const read = (text: string) => {
		n++;
		if (!text.trim()) return undefined;
		try {
			const line = JSON.parse(text) as Line | null;
			if (typeof line?.kind === 'string') return { n, text: text.trim(), line };
		} catch {
			// It is said below.
		}
		throw new BadLine(n);
	};
	try {
		for (;;) {
			const { done, value } = await reader.read();
			const lines = (rest + (done ? decoder.decode() : decoder.decode(value, { stream: true }))).split('\n');
			rest = done ? '' : (lines.pop() ?? '');
			for (const text of lines) {
				const v = read(text);
				if (v) yield v;
			}
			if (done) return;
		}
	} finally {
		reader.cancel().catch(() => {});
	}
}

/** A room of a file. Lines that somebody wrote by hand may name none. */
export interface FromRoom {
	key: string;
	board: string;
	room: string;
	events: number;
}

const keyOf = (l: Line) => JSON.stringify([l.board ?? '', l.room ?? '']);

/** What is in a file: its rooms with events, and whether it is an export that broke off. */
export async function look(file: Blob): Promise<{ rooms: FromRoom[]; cut: boolean }> {
	const rooms = new Map<string, FromRoom>();
	let exported = false;
	let ended = false;
	for await (const { line } of linesOf(file)) {
		if (line.kind === 'export') exported = true;
		if (line.kind === 'end') ended = true;
		if (line.kind !== 'event') continue;
		const key = keyOf(line);
		const r = rooms.get(key) ?? { key, board: line.board ?? '', room: line.room ?? '', events: 0 };
		r.events++;
		rooms.set(key, r);
	}
	return { rooms: [...rooms.values()], cut: exported && !ended };
}

export type Sum = Record<'imported' | 'duplicates' | 'dangling' | 'expiring', number>;

/**
 * Sends the events of one room of a file, in order and a call at a time, and says after
 * each how many went and what came of them. It may be done again from the beginning:
 * what is there is left alone.
 */
export async function importRoom(file: Blob, from: string, send: (lines: string) => Promise<Imported>, onSent: (events: number, sum: Sum) => void): Promise<void> {
	const encoder = new TextEncoder();
	// Who has an account on the site is told by a line of their own, in each call with something of theirs.
	const users = new Map<string, string>();
	let exported = false;
	let last = '';
	let batch: string[] = [];
	let at: number[] = [];
	let named = new Set<string>();
	let size = 0;
	let events = 0;
	const sum: Sum = { imported: 0, duplicates: 0, dangling: 0, expiring: 0 };
	const flush = async () => {
		if (!events) return;
		try {
			const v = await send(batch.join('\n'));
			for (const k of ['imported', 'duplicates', 'dangling', 'expiring'] as const) sum[k] += v[k];
		} catch (e) {
			// It counts the lines of the call, and who reads it has the file.
			if (isFluxAdminError(e)) e.message = e.message.replace(/\bline (\d+)/, (all, n) => (at[Number(n) - 1] ? `line ${at[Number(n) - 1]}` : all));
			throw e;
		}
		onSent(events, { ...sum });
		[batch, at, named, size, events] = [[], [], new Set(), 0, 0];
	};
	for await (const { n, text, line } of linesOf(file)) {
		if (line.kind === 'export') exported = true;
		if (line.kind === 'participant' && line.participant?.id && line.participant.user) users.set(line.participant.id, text);
		if (line.kind !== 'event' || keyOf(line) !== from) continue;
		let mine = text;
		if (exported && line.event?.ts) {
			// The clock of the database that it is from went back once; an import takes no such thing.
			if (last && Date.parse(line.event.ts) < Date.parse(last)) {
				line.event.ts = last;
				mine = JSON.stringify(line);
			} else last = line.event.ts;
		}
		const who = () => [...new Set([line.event?.sender?.id, ...(line.event?.mentions ?? [])])].filter((id): id is string => !!id && users.has(id) && !named.has(id));
		const more = () => [...who().map((id) => users.get(id) as string), mine];
		const bytes = (v: string[]) => v.reduce((n, l) => n + encoder.encode(l).length + 1, 0);
		let add = more();
		if (events && (batch.length + add.length > mostLines || size + bytes(add) > mostBytes)) {
			await flush();
			add = more();
		}
		for (const id of who()) named.add(id);
		for (const l of add) at.push(l === mine ? n : 0);
		batch.push(...add);
		size += bytes(add);
		events++;
	}
	await flush();
}
