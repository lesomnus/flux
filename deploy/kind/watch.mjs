// Clients of the SDK that chat in one room while something is done to the servers, and
// what they saw of it.
//
//   node deploy/kind/watch.mjs URL[,URL...] [seconds] [clients] [sends a second]
//
// With several URLs the clients take them in turns. The SDK has to be built. It fails when
// a client is without an event that is in the log, or a send was given up.
import { createFlux } from '../../sdk/packages/core/dist/index.js';

const [urls, seconds = 60, clients = 20, rate = 20] = process.argv.slice(2);
if (!urls) throw new Error('usage: watch.mjs URL[,URL...] [seconds] [clients] [sends a second]');
const bases = urls.split(',');
const board = process.env.BOARD ?? 'demo-chat';
const name = `watch-${Date.now().toString(36)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const began = Date.now();
const seen = { sockets: 0, refused: 0, byes: {}, noBye: 0, http: {}, fills: 0 };
const count = (o, k) => (o[k] = (o[k] ?? 0) + 1);

class Counted extends WebSocket {
	constructor(url) {
		super(url);
		let opened = false, bye = false, ours = false;
		seen.sockets++;
		this.addEventListener('open', () => (opened = true));
		this.addEventListener('message', (e) => {
			if (!e.data.startsWith('{"op":"bye"')) return;
			bye = true;
			count(seen.byes, JSON.parse(e.data).code);
		});
		this.addEventListener('close', () => {
			if (done || ours) return;
			if (!opened) seen.refused++;
			else if (!bye) seen.noBye++;
		});
		const close = this.close.bind(this);
		this.close = (...a) => { ours = true; close(...a); };
	}
}
const counted = async (input, init) => {
	const reads = String(input).includes('view=log');
	try {
		const res = await fetch(input, init);
		if (reads) seen.fills++;
		if (!res.ok) count(seen.http, res.status);
		return res;
	} catch (e) {
		count(seen.http, e.cause?.code ?? e.name);
		throw e;
	}
};

let done = false;
const all = await Promise.all(Array.from({ length: +clients }, async (_, i) => {
	const flux = createFlux({ url: bases[i % bases.length], board, seed: `${name}-${i}`, WebSocket: Counted, fetch: counted });
	const room = flux.room(name);
	const c = { flux, room, seqs: [], late: [], away: [], down: 0 };
	room.onEvent((e) => {
		c.seqs.push(e.seq);
		c.late.push(Date.now() - Number(e.body));
	});
	await room.subscribe().ready;
	flux.connection.subscribe(() => {
		const up = flux.connection.getSnapshot().status === 'open';
		if (!up && !c.down) c.down = Date.now();
		if (up && c.down) { c.away.push(Date.now() - c.down); c.down = 0; }
	});
	return c;
}));
const fills = seen.fills;
console.log(`${clients} clients in ${name} after ${Date.now() - began} ms`);

const sent = [], took = [];
const failed = {};
const start = Date.now();
for (let n = 0; Date.now() - start < seconds * 1000; n++) {
	await sleep(Math.max(0, start + (n * 1000) / rate - Date.now()));
	const at = Date.now();
	sent.push(all[n % all.length].room.send(String(at)).then(
		(e) => { took.push(Date.now() - at); return e.id; },
		(e) => { count(failed, e.code); return null; },
	));
}
const ids = (await Promise.all(sent)).filter(Boolean);
await sleep(5000);
done = true;

const log = [];
for (;;) {
	const page = await all[0].room.log({ after: log.at(-1)?.seq ?? 0, limit: 200 });
	if (!page.length) break;
	log.push(...page);
}
const stored = new Set(log.map((e) => e.id));
let missing = 0, twice = 0, disorder = 0;
for (const c of all) {
	const got = new Set(c.seqs);
	missing += log.filter((e) => !got.has(e.seq)).length;
	twice += c.seqs.length - got.size;
	disorder += c.seqs.filter((s, i) => i && s < c.seqs[i - 1]).length;
}
const spread = (xs) => {
	const s = xs.toSorted((a, b) => a - b), at = (q) => s[Math.min(s.length - 1, Math.floor(q * s.length))];
	return s.length ? `p50 ${at(0.5)}, p99 ${at(0.99)}, most ${s.at(-1)} ms (${s.length})` : 'none';
};
const report = {
	'sends, acknowledged, given up': `${sent.length}, ${ids.length}, ${JSON.stringify(failed)}`,
	'acknowledged and not in the log': ids.filter((id) => !stored.has(id)).length,
	'in the log more than once': log.length - new Set(log.map((e) => e.body + e.sender.id)).size,
	'events that a client is without': `${missing} of ${log.length * all.length}`,
	'told twice, out of order': `${twice}, ${disorder}`,
	'sockets opened, dropped by bye, without one, refused': `${seen.sockets}, ${JSON.stringify(seen.byes)}, ${seen.noBye}, ${seen.refused}`,
	'reads of the log to catch up': seen.fills - fills,
	'HTTP answers that were errors': JSON.stringify(seen.http),
	'without a socket': spread(all.flatMap((c) => c.away)),
	'time of a send': spread(took),
	'from a send to each client': spread(all.flatMap((c) => c.late)),
};
for (const [k, v] of Object.entries(report)) console.log(`${k.padEnd(54)} ${v}`);
for (const c of all) c.flux.close?.();
process.exit(missing || twice || disorder || ids.length !== sent.length || ids.some((id) => !stored.has(id)) ? 1 : 0);
