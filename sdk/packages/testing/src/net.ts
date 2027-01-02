// Faults made on the client's side of the wire, by standing between the SDK and
// the real `fetch` and `WebSocket`. They work whatever server is behind, so the
// suite can be hard on the SDK with the real one too.

interface Frame {
	op: string;
	[key: string]: unknown;
}

export class FaultyNet {
	/** URLs asked for, as `METHOD url`. */
	readonly requests: string[] = [];
	/** Frames the client sent. */
	readonly sent: Frame[] = [];
	/** Those that came, whatever became of them. */
	readonly received: Frame[] = [];
	readonly sockets = new Set<WebSocket>();
	opened = 0;

	/** Decides the fate of an `event` frame that arrives. */
	onDelivery: ((frame: Frame) => 'pass' | 'drop' | 'hold') | null = null;
	/** Makes a request fail: `before` it is sent, or `after` the server served it. */
	onRequest: ((method: string, url: string) => 'pass' | 'before' | 'after' | Response) | null = null;
	/** Refuses new sockets while true. */
	refuseSockets = false;
	/** Sockets that are dead without a word: nothing gets through, and nobody says that they closed. */
	readonly #dead = new Set<WebSocket>();
	readonly #held: (() => void)[] = [];

	readonly fetch: typeof fetch = async (input, init) => {
		const method = init?.method ?? 'GET';
		const url = String(input);
		this.requests.push(`${method} ${url}`);
		const fate = this.onRequest?.(method, url) ?? 'pass';
		if (fate instanceof Response) return fate;
		if (fate === 'before') throw new TypeError('fetch failed (injected)');
		const res = await globalThis.fetch(input, init);
		if (fate === 'after') {
			await res.text();
			throw new TypeError('connection lost (injected)');
		}
		return res;
	};

	readonly WebSocket: new (url: string) => WebSocket;

	constructor() {
		const net = this;
		this.WebSocket = class extends globalThis.WebSocket {
			#onmessage: ((ev: MessageEvent) => unknown) | null = null;

			constructor(url: string) {
				if (net.refuseSockets) url = 'ws://127.0.0.1:1/refused';
				super(url);
				net.opened++;
				net.sockets.add(this);
				this.addEventListener('close', () => net.sockets.delete(this));
				this.addEventListener('message', (ev) => {
					if (net.#dead.has(this)) return;
					const pass = () => this.#onmessage?.(ev);
					const f = JSON.parse(String(ev.data)) as Frame;
					net.received.push(f);
					const fate = f.op === 'event' ? (net.onDelivery?.(f) ?? 'pass') : 'pass';
					if (fate === 'pass') pass();
					else if (fate === 'hold') net.#held.push(pass);
				});
			}

			override set onmessage(fn: ((ev: MessageEvent) => unknown) | null) {
				this.#onmessage = fn;
			}

			override send(data: string): void {
				net.sent.push(JSON.parse(data) as Frame);
				if (!net.#dead.has(this)) super.send(data);
			}

			/** Plays a frame the server did not send. */
			inject(frame: Frame): void {
				this.#onmessage?.(new MessageEvent('message', { data: JSON.stringify(frame) }));
			}
		};
	}

	/** Lets held deliveries through, the last one first. */
	releaseReversed(): void {
		for (const f of this.#held.splice(0).reverse()) f();
	}

	/** Lets one held delivery through: that at `i` of those still held. */
	release(i: number): void {
		for (const f of this.#held.splice(i, 1)) f();
	}

	/** Has the sockets there are now die without a word. */
	kill(): void {
		for (const s of this.sockets) this.#dead.add(s);
	}

	/** Closes every socket under the client's feet. */
	cut(): void {
		for (const s of this.sockets) s.close();
	}

	/** Makes every socket hear `bye` and close, as when the server says it. */
	bye(code: string): void {
		for (const s of [...this.sockets]) {
			(s as WebSocket & { inject(f: Frame): void }).inject({ op: 'bye', code });
			s.close();
		}
	}
}
