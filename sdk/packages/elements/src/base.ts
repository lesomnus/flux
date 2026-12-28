import { type CaptchaParams, createFlux, type Flux, type FluxOptions, isErased, type Member, type Participant, type Store } from '@lesomnus/flux';
import type { PushLike } from './bell.ts';
import { fill, isKorean, languageOf, localeOf } from './count-text.ts';
import { adopt, patch } from './dom.ts';
import { isMissing, load, part } from './later.ts';
import { type Child, h, letter, type Props, type VNode } from './node.ts';
import { type Part, type Parts, worker } from './parts.ts';
import { en, ko, type Strings } from './strings.ts';
import { css, dresser } from './style.ts';

/** Who wrote something, as `avatarFor` is asked about them. */
export type Author = Pick<Participant, 'id' | 'kind' | 'name' | 'user'>;
/** An address of a picture, or what to show in its place; nothing is the picture that the elements make. */
export type Avatar = string | Node | null | undefined | void;
/**
 * Finds the picture of somebody. `user` is the site's own id of them, which only boards with `user_ids` tell. It is asked
 * once for each person and element.
 */
export type AvatarFor = (author: Author) => Avatar | Promise<Avatar>;

/** What every element of a page falls back to when it does not say it itself. */
export interface Defaults {
	/** Where the message server is. */
	url?: string;
	board?: string;
	/** The site's signed token, or a function that gets one: see `userToken` of `createFlux`. */
	userToken?: FluxOptions['userToken'];
	/** A display name to suggest for an anonymous visitor. */
	name?: string;
	/** Texts to use in place of the built-in ones. */
	strings?: Partial<Strings>;
	/** The pictures of who writes, from the site's own profiles. */
	avatarFor?: AvatarFor | undefined;
	/**
	 * Push messages for who presses the bell, made of `@lesomnus/flux-push`:
	 * `(flux) => createPush(flux, { … })`. Without it the bell only follows the room, for boards
	 * whose site is told by a webhook.
	 */
	push?: ((flux: Flux) => PushLike) | undefined;
	/** Whether the visitor's typing is told of, and that of others shown: as the attribute `typing` of `<flux-chat>`. */
	typing?: 'on' | 'off' | 'send' | 'receive' | undefined;
	/** Whether the visitor is among who is here, and is shown who else is: as the attribute `presence` of `<flux-chat>`. */
	presence?: 'on' | 'off' | 'show' | 'receive' | undefined;
	/** Where messages are kept until they are sent, or false for nowhere: see `createFlux`. */
	outbox?: FluxOptions['outbox'];
	/** Where the worker for proof of work is, when it is not next to the script: see `createFlux`. */
	proofWorker?: string | false;
	/**
	 * Gets the token of a captcha, for boards that ask anonymous visitors for one: it shows the widget of
	 * `provider` in `container`, which is in the page and not in a shadow tree, next to where they write. It
	 * may be called again for another try. Proof of work needs none.
	 */
	captcha?: ((params: CaptchaParams & { container: HTMLElement }) => string | Promise<string>) | undefined;
}

// `<script src="…" data-url="…" data-board="…">` says it for the page. A module has no such script.
const script = globalThis.document?.currentScript as HTMLScriptElement | null | undefined;
let defaults: Defaults = {};
if (script?.dataset['url']) defaults.url = script.dataset['url'];
if (script?.dataset['board']) defaults.board = script.dataset['board'];

const all = new Set<FluxElement>();

/** Says for the whole page what elements do not say themselves. Those that are there begin again. */
export function configure(options: Defaults): void {
	defaults = { ...defaults, ...options };
	for (const el of all) el.restart();
}

interface Shared {
	flux: Flux;
	place: string;
	uses: number;
	push?: { by: Defaults['push']; made: PushLike | null };
	end?: ReturnType<typeof setTimeout> | undefined;
	/** Where the visitor wrote last, or could: a captcha shows there. */
	writer?: FluxElement | undefined;
}

/** Elements for the same board and visitor share a client, and with it one socket. */
const clients = new Map<string, Shared>();
const functions = new WeakMap<object, number>();
let numbered = 0;
/** How long a client is kept that no element uses, for one that is moved in the page; in ms. */
const KEEP_MS = 1_000;

function take(o: Pick<FluxOptions, 'url' | 'board' | 'userToken' | 'name'>, any: boolean, live: boolean): Shared {
	const { userToken } = o;
	if (typeof userToken === 'function' && !functions.has(userToken)) functions.set(userToken, ++numbered);
	const who = typeof userToken === 'function' ? functions.get(userToken) : (userToken ?? '');
	const place = JSON.stringify([o.url, o.board]);
	const key = JSON.stringify([place, who, o.name]) + (any ? ' count' : '');
	// A count is the same for everybody, and follows what is written through the client it shares.
	let shared = any ? [...clients.values()].find((c) => c.place === place) : clients.get(key);
	if (!shared) {
		// Whoever was never here has nothing of their own on the page, so reading takes no
		// session. For others it says which messages and reactions are theirs.
		const known = userToken !== undefined || seen();
		const made: Shared = {
			flux: createFlux({
				...o,
				publicRead: any || !(known || live),
				proofWorker: defaults.proofWorker ?? worker,
				outbox: defaults.outbox,
				captcha: (params) => {
					if (!made.writer || !defaults.captcha) throw new Error(`the board asks for a captcha of ${params.provider}: give configure() a \`captcha\``);
					return made.writer.captcha(params, defaults.captcha);
				},
			}),
			place,
			uses: 0,
		};
		shared = made;
		clients.set(key, shared);
	}
	shared.uses++;
	clearTimeout(shared.end);
	return shared;
}

function release(shared: Shared): void {
	if (--shared.uses > 0) return;
	shared.end = setTimeout(() => {
		for (const [k, c] of clients) if (c === shared) clients.delete(k);
		shared.push?.made?.close?.();
		shared.flux.close();
	}, KEEP_MS);
}

/** Whether the SDK made a seed for this visitor before. */
function seen(): boolean {
	try {
		return localStorage.getItem('flux.seed') !== null;
	} catch {
		return false;
	}
}

/** Gives a shadow root its looks; what is returned goes into it. */
const dress = dresser(css);

/** An address that an `<img>` may have, whatever a profile says. */
function pictureUrl(v: string): string | null {
	try {
		const { protocol, href } = new URL(v, document.baseURI);
		return v && (/^https?:$/.test(protocol) || /^data:image\//i.test(href)) ? href : null;
	} catch {
		return null;
	}
}

/** Making one takes longer than all else about a message. */
const formats = new Map<string, Intl.DateTimeFormat>();

/** @internal While static.ts makes an element, which is one of no page, though there may be a DOM as in tests. */
export const making = { still: false };

// Importing this where there is no DOM must not fail.
const Base = class extends ((globalThis.HTMLElement ?? class {}) as typeof HTMLElement) {
	constructor() {
		// Only a registry can make a real one.
		if (making.still) return Object.create(new.target.prototype) as HTMLElement;
		super();
	}
} as typeof HTMLElement;

/** @internal What the page says of typing. */
export const typingOf = (): string => defaults.typing ?? 'on';

/** @internal What an element, or else the page, says of who is here. What is neither of the words is neither of them. */
export const presenceOf = (said: string | null, way: 'show' | 'receive'): boolean => ['', 'on', way].includes(said ?? defaults.presence ?? 'on');

/** What the elements have in common: where they connect, their language, and drawing. */
export abstract class FluxElement extends Base {
	/** @internal Those that make another client or room. The others only draw anew. */
	static readonly sources: readonly string[] = ['url', 'board', 'room', 'user-token', 'name'];
	static get observedAttributes(): string[] {
		return [...this.sources, 'lang', 'theme', 'label', 'reactions', 'plain'];
	}
	/** @internal What is a property that a script may set before the element is defined. */
	static readonly settable: readonly string[] = ['userToken', 'strings', 'avatarFor'];

	readonly #body!: HTMLElement;
	/** What a server put next to the body, such as the styles. They go once it is drawn here. */
	#served: Element[] = [];
	#shared: Shared | null = null;
	#stops: (() => void)[] = [];
	#starting = false;
	#drawing = false;
	#userToken: FluxOptions['userToken'];
	/** The same object for as long as it is not set: what is drawn is compared by it. */
	#strings: Partial<Strings> = {};
	#after: (() => void)[] = [];
	#avatarFor: AvatarFor | undefined;
	/** What `#asked` said, by person; null is nothing, or not yet. */
	readonly #avatars = new Map<string, string | Node | null>();
	#asked: AvatarFor | undefined;
	/** Pictures that did not load. */
	readonly #broken = new Set<string>();

	constructor() {
		super();
		if (making.still) return;
		const there = this.shadowRoot;
		const body = there && [...there.children].find((el): el is HTMLElement => el.localName === 'div');
		if (body) this.#served = [...there.children].filter((el) => el !== body);
		const root = there ?? this.attachShadow({ mode: 'open' });
		this.#body = body ?? document.createElement('div');
		root.append(...dress(root), this.#body);
	}

	/** @internal Whether what is shown was drawn by a server. */
	get served(): boolean {
		return this.#served.length > 0;
	}

	/** The site's signed token of the visitor, or a function that gets one, asked again whenever a session is renewed. */
	get userToken(): FluxOptions['userToken'] {
		return this.#userToken ?? this.getAttribute('user-token') ?? defaults.userToken;
	}
	set userToken(v: FluxOptions['userToken']) {
		if (v === this.#userToken) return;
		this.#userToken = v;
		this.restart();
	}

	/** Texts in place of the built-in ones, some or all. */
	get strings(): Partial<Strings> {
		return this.#strings;
	}
	set strings(v: Partial<Strings>) {
		this.#strings = v ?? {};
		this.update();
	}

	/** Finds the pictures of who writes: see {@link AvatarFor}. Another function has all of them asked for anew. */
	get avatarFor(): AvatarFor | undefined {
		return this.#avatarFor ?? defaults.avatarFor;
	}
	set avatarFor(v: AvatarFor | undefined) {
		if (v === this.#avatarFor) return;
		this.#avatarFor = v;
		this.redraw();
	}

	/** What the page has for somebody. */
	#given({ id, kind, name, user }: Author): string | Node | null {
		const by = this.avatarFor;
		if (by !== this.#asked) {
			this.#avatars.clear();
			this.#broken.clear();
		}
		this.#asked = by;
		if (!by) return null;
		// Boards may begin to tell of `user` while this is there.
		const key = JSON.stringify([id, user]);
		const had = this.#avatars.get(key);
		if (had !== undefined) return had;
		const keep = (v: Avatar) => {
			const kept = typeof v === 'string' ? pictureUrl(v) : v instanceof Node ? v : null;
			this.#avatars.set(key, kept);
			return kept;
		};
		keep(null);
		try {
			const v = by({ id, kind, name, ...(user === undefined ? {} : { user }) });
			if (typeof (v as Promise<Avatar> | null)?.then !== 'function') return keep(v as Avatar);
			(v as Promise<Avatar>).then((found) => {
				if (by === this.#asked && keep(found)) this.redraw();
			}).catch((error: unknown) => console.warn(error));
		} catch (error) {
			console.warn(error);
		}
		return null;
	}

	/** @internal The picture of somebody: what the page has, that of a bot, or else the first letter of the name. */
	picture(who: Participant | Member | null, name: string): VNode {
		const erased = isErased(who as Participant | null);
		const bot = who && 'avatar' in who && /^https:/.test(who.avatar ?? '') ? who.avatar! : null;
		// Of who was never here there is nothing to ask by.
		const node = who?.kind && !erased ? (this.#given(who as Author) ?? bot) : null;
		const src = typeof node === 'string' && this.#broken.has(node) ? null : node;
		if (typeof src === 'string') {
			const onerror = () => {
				this.#broken.add(src);
				this.redraw();
			};
			return h('img', { class: 'avatar', part: 'avatar', onerror, src, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
		}
		// Without a hue there is no colour behind it.
		return src ? h('span', { class: 'avatar', part: 'avatar', 'aria-hidden': 'true', style: { '--hue': '' }, node: src }) : letter(who?.id ?? '', name, erased);
	}

	/** The client this element uses, for what it does not do itself; null while it is not in a page or not set up. */
	get flux(): Flux | null {
		return this.#shared?.flux ?? null;
	}

	/** @internal One for each client, since it goes by who the visitor is. */
	get push(): PushLike | null {
		const shared = this.#shared;
		const by = defaults.push;
		if (!shared || !by) return null;
		if (shared.push?.by !== by) {
			shared.push?.made?.close?.();
			shared.push = { by, made: null };
			try {
				shared.push.made = by(shared.flux);
			} catch (error) {
				console.error(error);
			}
		}
		return shared.push.made;
	}

	/** @internal The visitor is about to write in here. */
	writes(): void {
		if (this.#shared) this.#shared.writer = this;
	}

	/** @internal Ends the asking for a captcha, as the visitor wants to. */
	dismiss: (() => void) | null = null;

	/** @internal A place in the page for the widget, which the slot `captcha` shows. */
	async captcha(params: CaptchaParams, ask: NonNullable<Defaults['captcha']>): Promise<string> {
		const container = document.createElement('div');
		container.slot = 'captcha';
		this.append(container);
		try {
			return await new Promise<string>((resolve, reject) => {
				this.dismiss = () => reject(new Error('dismissed'));
				params.signal.addEventListener('abort', this.dismiss);
				(async () => ask({ ...params, container }))().then(resolve, reject);
				this.update();
			});
		} finally {
			this.dismiss = null;
			container.remove();
			this.update();
		}
	}

	/** Asks for the token again: call it when the visitor signed in or out. */
	async renew(): Promise<void> {
		await this.flux?.renew();
	}

	/** @internal */
	connectedCallback(): void {
		all.add(this);
		// What a script set before the element was defined hides the accessors.
		const own = this as Record<string, unknown>;
		for (const k of (this.constructor as typeof FluxElement).settable) {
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
		this.halt();
	}

	/** @internal */
	attributeChangedCallback(name: string, was: string | null, now: string | null): void {
		if (was === now) return;
		if ((this.constructor as typeof FluxElement).sources.includes(name)) this.restart();
		else this.update();
	}

	/** @internal Begins anew once, for all that changed in one go. */
	restart(): void {
		if (this.#starting || !this.isConnected) return;
		this.#starting = true;
		this.wait(() => {
			this.#starting = false;
			this.halt();
			if (!this.isConnected) return;
			const url = this.getAttribute('url') ?? defaults.url;
			const board = this.getAttribute('board') ?? defaults.board;
			if (url && board && (this.getAttribute('room') || !this.needsRoom)) {
				const { userToken } = this;
				const name = this.getAttribute('name') ?? defaults.name;
				try {
					this.#shared = take({ url, board, ...(userToken ? { userToken } : {}), ...(name ? { name } : {}) }, this.shares, this.follows);
					this.start(this.#shared.flux);
				} catch (error) {
					console.error(error);
					this.halt();
					this.tell('flux-error', { error });
				}
			} else if (!(url && board) || this.getAttribute('room') === null) {
				// An empty room is one that is chosen later.
				console.warn(`<${this.localName}> needs the attributes url, board${this.needsRoom ? ' and room' : ''}, or configure() for the first two`);
			}
			this.update();
		});
	}

	/** @internal */
	halt(): void {
		this.dismiss?.();
		for (const stop of this.#stops.splice(0)) stop();
		if (this.#shared) release(this.#shared);
		this.#shared = null;
	}

	/** @internal Whether any client of the board will do. */
	get shares(): boolean {
		return false;
	}
	/** @internal */
	get needsRoom(): boolean {
		return true;
	}
	/** @internal Whether it follows the room, which takes a session in any case. */
	get follows(): boolean {
		return false;
	}
	/** @internal */
	wait(fn: () => void): void {
		queueMicrotask(fn);
	}
	/** @internal */
	abstract start(flux: Flux): void;
	/** @internal */
	abstract view(): Child[];
	/** @internal */
	beforeDraw(): void {}
	/** @internal */
	drawn(): void {}

	/** @internal Runs when the element leaves the page or begins anew. */
	onStop(stop: () => void): void {
		this.#stops.push(stop);
	}

	/** @internal Draws whenever the store changes, and gives it back. */
	watch<T extends Store<unknown>>(store: T): T {
		this.onStop(store.subscribe(() => this.update()));
		return store;
	}

	/** @internal Draws once for all that changed in one go. */
	update(): void {
		if (this.#drawing) return;
		this.#drawing = true;
		queueMicrotask(() => {
			this.#drawing = false;
			if (!this.isConnected) return;
			if (this.#shared) {
				this.beforeDraw();
				this.#lacks = false;
				const view = this.view();
				// What a server drew is not to change into less.
				if (this.served && this.#lacks) return;
				if (this.served) adopt(this.#body, view);
				patch(this.#body, view);
				for (const el of this.#served.splice(0)) el.remove();
				this.drawn();
			} else {
				patch(this.#body, []);
			}
			for (const fn of this.#after.splice(0)) fn();
		});
	}

	#lacks = false;

	/** @internal Something that is loaded when it is needed; null until it is there, and it is drawn again then. */
	use<K extends Part>(name: K): Parts[K] | null {
		const there = part(name);
		if (there) return there;
		if (isMissing(name)) return null;
		this.#lacks = true;
		if (this.#awaited.has(name)) return null;
		this.#awaited.add(name);
		const over = () => {
			this.#awaited.delete(name);
			this.redraw();
		};
		load(name).then(over, over);
		return null;
	}
	readonly #awaited = new Set<Part>();

	/** @internal */
	need<K extends Part>(name: K): Promise<Parts[K]> {
		return load(name);
	}

	/** @internal Loads what is likely to be needed. When that fails, whoever needs it tries again. */
	ahead(name: Part): void {
		load(name).catch(() => {});
	}

	/** @internal For a button that needs it: it is on its way before the button is pressed. */
	soon(name: Part): Props {
		const go = () => this.ahead(name);
		return { onpointerenter: go, onfocus: go };
	}

	/** @internal Draws all of it again. */
	redraw(): void {
		this.update();
	}

	/** @internal Moves the focus to what has the id, once it is drawn, or to the first button of a group. */
	focusOn(id: string): void {
		this.#after.push(() => {
			const el = this.byId(id);
			(el?.localName === 'div' ? el.querySelector('button') : el)?.focus();
		});
		this.update();
	}

	/** @internal */
	byId(id: string): HTMLElement | null {
		return this.shadowRoot!.getElementById(id);
	}

	/** @internal The language that is asked for: here, around it, or on the page. */
	get language(): string {
		return languageOf(this);
	}

	/** @internal */
	t(key: keyof Strings, values?: Record<string, string | number>): string {
		const base = isKorean(this.language) ? ko : en;
		return fill(this.#strings[key] ?? defaults.strings?.[key] ?? base[key], values);
	}

	/** @internal */
	many(one: 'commentsOne' | 'repliesOne' | 'newCommentsOne' | 'newRepliesOne' | 'votersOne', other: 'comments' | 'replies' | 'newComments' | 'newReplies' | 'voters', n: number): string {
		return n === 1 ? this.t(one) : this.t(other, { n: this.number(n) });
	}

	/** @internal */
	number(n: number, style?: Intl.NumberFormatOptions): string {
		return n.toLocaleString(this.#locale, style);
	}

	/** @internal "12 seconds", in the unit that says it well. */
	lasts(seconds: number): string {
		const [n, unit] = seconds < 100 ? [seconds, 'second'] : seconds < 6_000 ? [Math.ceil(seconds / 60), 'minute'] : [Math.ceil(seconds / 3_600), 'hour'];
		return this.number(n, { style: 'unit', unit, unitDisplay: 'long' });
	}

	/** @internal */
	when(ts: string, style: Intl.DateTimeFormatOptions): string {
		const locale = this.#locale;
		const key = JSON.stringify([locale, style]);
		let format = formats.get(key);
		if (!format) formats.set(key, (format = new Intl.DateTimeFormat(locale, style)));
		return format.format(new Date(ts));
	}

	/** @internal "5 minutes ago", and a date for what is older than a week. */
	ago(ts: string): string {
		const s = Math.min(0, (Date.parse(ts) - Date.now()) / 1_000);
		const f = new Intl.RelativeTimeFormat(this.#locale, { numeric: 'auto' });
		if (s > -45) return f.format(0, 'second');
		if (s > -45 * 60) return f.format(Math.min(-1, Math.round(s / 60)), 'minute');
		if (s > -22 * 3600) return f.format(Math.min(-1, Math.round(s / 3600)), 'hour');
		if (s > -7 * 86_400) return f.format(Math.min(-1, Math.round(s / 86_400)), 'day');
		return this.when(ts, { dateStyle: 'medium' });
	}

	get #locale(): string | undefined {
		return localeOf(this.language);
	}

	/** @internal Tells the page. It passes the borders of shadow trees. */
	tell(type: string, detail: unknown): void {
		this.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true }));
	}
}
