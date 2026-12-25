// `<flux-count>` alone, for pages that have counts and nothing else of flux: a small script in
// place of the elements. It asks and says it as they do, by the same code, but has no client, so no
// session, no socket, and nothing that it could hear of.
import { type CountList, createCounts } from '@lesomnus/flux';
import { type counted, countText, languageOf } from './count-text.ts';
import { isOn } from './node.ts';
import { dresser, hostCss } from './style.ts';

/** What every count of a page falls back to when it does not say it itself. */
export interface CountDefaults {
	/** Where the message server is. */
	url?: string;
	board?: string;
	/** Texts to use in place of the built-in ones. */
	strings?: Partial<(typeof counted)['en']>;
}

const script = globalThis.document?.currentScript as HTMLScriptElement | null | undefined;
let defaults: CountDefaults = {};
if (script?.dataset['url']) defaults.url = script.dataset['url'];
if (script?.dataset['board']) defaults.board = script.dataset['board'];

const all = new Set<FluxCount>();

/** Says for the whole page what counts do not say themselves. Those that are there begin again. */
export function configure(options: CountDefaults): void {
	defaults = { ...defaults, ...options };
	for (const el of all) el.restart();
}

/** One for each board, so that all of its counts are asked for in one go. */
const boards = new Map<string, ReturnType<typeof createCounts>>();
const dress = dresser(hostCss);

/** `<flux-count url board room>`, as the elements have it, but for what is written on the page: it counts when it is drawn, and at `refresh()`. */
export class FluxCount extends (globalThis.HTMLElement ?? (class {} as typeof HTMLElement)) {
	static readonly observedAttributes: readonly string[] = ['url', 'board', 'room', 'lang', 'plain'];

	readonly #body = document.createElement('div');
	#list: CountList | null = null;
	#stop: (() => void) | undefined;
	#starting = false;
	#told: number | null = null;
	#strings: CountDefaults['strings'];

	constructor() {
		super();
		const root = this.attachShadow({ mode: 'open' });
		this.#body.append(document.createElement('slot'));
		root.append(...dress(root), this.#body);
	}

	/** The number alone. It is the attribute. */
	get plain(): boolean {
		return this.hasAttribute('plain');
	}
	set plain(v: boolean) {
		this.toggleAttribute('plain', isOn(v));
	}

	/** Texts in place of the built-in ones, some or all. */
	get strings(): NonNullable<CountDefaults['strings']> {
		return this.#strings ?? {};
	}
	set strings(v: CountDefaults['strings']) {
		this.#strings = v;
		this.#draw();
	}

	/** Counts again. */
	async refresh(): Promise<void> {
		const list = this.#list;
		await list?.refresh();
		const error = list?.getSnapshot().error;
		if (error && list === this.#list) this.#tell('flux-error', { error });
	}

	/** @internal */
	connectedCallback(): void {
		all.add(this);
		// What a script set before the element was defined hides the accessors.
		const own = this as Record<string, unknown>;
		for (const k of ['strings', 'plain']) {
			if (!Object.hasOwn(this, k)) continue;
			const v = own[k];
			delete own[k];
			own[k] = v;
		}
		this.restart();
	}

	/** @internal */
	disconnectedCallback(): void {
		all.delete(this);
		this.#halt();
	}

	/** @internal */
	attributeChangedCallback(name: string, was: string | null, now: string | null): void {
		if (was === now) return;
		if (name === 'lang' || name === 'plain') this.#draw();
		else this.restart();
	}

	/** @internal Begins anew once, for all that changed in one go. */
	restart(): void {
		if (this.#starting || !this.isConnected) return;
		this.#starting = true;
		queueMicrotask(() => {
			this.#starting = false;
			this.#halt();
			if (this.isConnected) this.#start();
		});
	}

	#start(): void {
		const url = this.getAttribute('url') ?? defaults.url;
		const board = this.getAttribute('board') ?? defaults.board;
		const room = this.getAttribute('room');
		this.#body.replaceChildren(document.createElement('slot'));
		if (!url || !board || room === null) {
			console.warn('<flux-count> needs the attributes url, board and room, or configure() for the first two');
			return;
		}
		if (!room) return; // one that is chosen later
		const key = JSON.stringify([url, board]);
		let counts = boards.get(key);
		try {
			if (!counts) boards.set(key, (counts = createCounts({ url, board })));
		} catch (error) {
			console.error(error);
			this.#tell('flux-error', { error });
			return;
		}
		this.#told = null;
		this.#list = counts([room]);
		this.#stop = this.#list.subscribe(() => this.#draw());
		this.#draw();
		void this.refresh();
	}

	#halt(): void {
		this.#stop?.();
		this.#stop = undefined;
		this.#list = null;
	}

	#draw(): void {
		const n = this.#list?.getSnapshot().counts[0]?.messages;
		if (n === undefined) return;
		const span = document.createElement('span');
		span.setAttribute('part', 'count');
		span.textContent = countText(n, languageOf(this), this.plain, { ...defaults.strings, ...this.#strings });
		this.#body.replaceChildren(span);
		if (n !== this.#told) this.#tell('flux-count', { count: (this.#told = n) });
	}

	#tell(type: string, detail: unknown): void {
		this.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true }));
	}
}

// Whichever script comes first has the tag.
const registry = globalThis.customElements;
if (registry && !registry.get('flux-count')) registry.define('flux-count', FluxCount);
