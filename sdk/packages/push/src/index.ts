import { type Flux, FluxError, isFluxError } from '@lesomnus/flux';

/**
 * How push messages are for the visitor, in this browser:
 *
 * - `unsupported`: the browser has none, or the page is not on https.
 * - `install`: an iPhone or iPad, where only a site added to the Home Screen has them.
 * - `unavailable`: the board or the server sends none, or not to this visitor.
 * - `denied`: the visitor said no. Only they can change that, in the browser's settings.
 * - `off`: it can be turned on with `subscribe()`.
 * - `on`: messages come to this browser.
 */
export type PushStatus = 'unsupported' | 'install' | 'unavailable' | 'denied' | 'off' | 'on';

/** What a click on a notification asks the page to show. */
export interface PushTarget {
	/** The address made from the template. */
	readonly url: string;
	readonly board: string;
	readonly room: string;
	/** The id of the message, and its seq. */
	readonly event: string;
	readonly seq: number;
	readonly reason: 'mention' | 'reply' | 'follow' | 'direct';
}

/** What {@link createPush} takes. */
export interface PushOptions {
	/** Where the site has its copy of `flux-push-sw.js`, such as `/flux-push/flux-push-sw.js`. */
	serviceWorker: string;
	/** The scope to register it with: its directory by default. */
	scope?: string;
	/**
	 * Where a message is on the site: a template with `{room}`, `{event}` and
	 * `{board}`, such as `/posts/{room}#{event}`. `{+room}` leaves the slashes of the
	 * room's name as they are.
	 */
	url: string;
	/**
	 * Where the message server is, for a board with public reads: the notification then
	 * shows who wrote and what, which the worker reads there. Without it a notification
	 * says so only where the board puts it in the push message.
	 */
	api?: string;
	/** An image to show with the notification. */
	icon?: string;
	/**
	 * Called when a notification was clicked and this page is where the message is. By
	 * default the page goes to the address of the message, which only changes the hash.
	 */
	onOpen?: (target: PushTarget) => void;
}

/** What is remembered of a visitor who turned it on. */
interface Kept {
	endpoint: string;
	participant: string;
	at: number;
}

const DAY_MS = 86_400_000;
const PREFIX = 'flux-push:';

/** Push messages in this browser, for one board. */
export class FluxPush {
	readonly #flux: Flux;
	readonly #options: PushOptions;
	readonly #key: string;
	readonly #stops: (() => void)[] = [];
	/** What changes the subscription goes one after another. */
	#queue: Promise<unknown> = Promise.resolve();

	/** @internal */
	constructor(flux: Flux, options: PushOptions) {
		this.#flux = flux;
		this.#options = options;
		this.#key = PREFIX + flux.board;
		if (!supported()) return;

		const open = options.onOpen ?? ((t: PushTarget) => location.assign(t.url));
		const heard = ({ data }: MessageEvent) => {
			if (data?.type === 'flux-push:open' && data.board === flux.board) open(data);
		};
		navigator.serviceWorker.addEventListener('message', heard);
		// Without it the browser keeps what came before the page had loaded.
		navigator.serviceWorker.startMessages();
		this.#stops.push(() => navigator.serviceWorker.removeEventListener('message', heard));

		// Whoever the page is of now is who hears: it is told again after signing in or out.
		// No session is opened for that, since a page of comments may need none.
		const check = () => {
			const { status, participant } = flux.session.getSnapshot();
			if (status !== 'open' || !this.#stale(participant?.id ?? '')) return;
			void (participant ? this.sync() : this.#leave()).catch(() => {}); // on the next page then
		};
		this.#stops.push(flux.session.subscribe(check));
		check();
	}

	/** How it is now. It never asks the visitor for anything, but opens a session. */
	async status(): Promise<PushStatus> {
		const can = supported() ? null : installable() ? 'install' : 'unsupported';
		if (can) return can;
		if ((await this.#serverKey()) === null) return 'unavailable';
		if (Notification.permission === 'denied') return 'denied';
		if (Notification.permission !== 'granted') return 'off';
		const kept = this.#kept();
		const sub = await (await this.#registration())?.pushManager.getSubscription();
		return kept && sub?.endpoint === kept.endpoint ? 'on' : 'off';
	}

	/**
	 * Asks the visitor when they were not asked before, and has push messages come here.
	 * Call it straight from a click, or browsers do not ask. Resolves to how it is then,
	 * which is `denied` or `off` when the visitor did not want it. Rejects when the server or the push
	 * service of the browser cannot be reached.
	 */
	async subscribe(): Promise<PushStatus> {
		if (!supported()) return this.status();
		// Before anything else is waited for, while the click still counts.
		const permission = await Notification.requestPermission();
		if (permission !== 'granted') return permission === 'denied' ? 'denied' : 'off';
		return this.#one(() => this.#turnOn());
	}

	/** Stops them for this board, in this browser. */
	unsubscribe(): Promise<PushStatus> {
		return this.#one(async () => {
			const kept = this.#kept();
			const sub = supported() ? await (await this.#registration())?.pushManager.getSubscription() : null;
			const endpoint = sub?.endpoint ?? kept?.endpoint;
			this.#keep(null);
			// Another board of the site may use the same. When none does, nothing comes from
			// now on, whether the server hears of it or not.
			const last = !anyKept();
			if (last) await sub?.unsubscribe();
			if (endpoint) {
				await this.#flux.removePushSubscription(endpoint).catch((e: unknown) => {
					if (!last) {
						if (kept) this.#keep(kept);
						throw e;
					}
				});
			}
			return supported() && Notification.permission === 'denied' ? 'denied' : 'off';
		});
	}

	/**
	 * Tells the server again where to send, for a visitor who turned it on before:
	 * browsers change the address now and then. It happens by itself, once a day and after
	 * signing in or out, when the page has a session. It never asks the visitor.
	 */
	async sync(): Promise<void> {
		await this.#one(async () => {
			if (!supported() || !this.#kept()) return;
			if (Notification.permission === 'granted') await this.#turnOn();
			else this.#keep(null); // they took the permission away
		});
	}

	/** Who turned it on signed out, and nobody took their place: it waits for them to come back. */
	#leave(): Promise<void> {
		return this.#one(async () => {
			const kept = this.#kept();
			if (!kept || this.#flux.session.getSnapshot().participant) return;
			await this.#flux.removePushSubscription(kept.endpoint);
			this.#keep({ ...kept, participant: '', at: Date.now() });
		});
	}

	/** Stops listening. What was turned on stays on. */
	close(): void {
		for (const stop of this.#stops.splice(0)) stop();
	}

	async #turnOn(): Promise<PushStatus> {
		const key = await this.#serverKey();
		if (key === null) return 'unavailable';
		const registration = await this.#register();
		let sub = await registration.pushManager.getSubscription();
		// One made with another key would be refused by the push service.
		if (sub && encode(sub.options.applicationServerKey) !== key) {
			await sub.unsubscribe();
			sub = null;
		}
		try {
			sub ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: decode(key) });
		} catch (e) {
			throw new FluxError('unavailable', 'the browser cannot reach its push service', { cause: e });
		}
		const before = this.#kept();
		await this.#flux.addPushSubscription(sub.toJSON());
		if (before && before.endpoint !== sub.endpoint) await this.#flux.removePushSubscription(before.endpoint).catch(() => {});
		const participant = this.#flux.session.getSnapshot().participant?.id ?? '';
		this.#keep({ endpoint: sub.endpoint, participant, at: Date.now() });
		return 'on';
	}

	/** Null when nothing can be pushed to this visitor. */
	async #serverKey(): Promise<string | null> {
		const { board, participant } = await this.#flux.open();
		if (!board?.features.notifications || !participant) return null;
		try {
			return (await this.#flux.notificationPrefs()).pushKey;
		} catch (e) {
			if (isFluxError(e, 'forbidden')) return null;
			throw e;
		}
	}

	get #scope(): string {
		return new URL(this.#options.scope ?? './', new URL(this.#options.serviceWorker, location.href)).href;
	}

	/** The one of this scope, and not another whose scope is around it. */
	async #registration(): Promise<ServiceWorkerRegistration | undefined> {
		const r = await navigator.serviceWorker.getRegistration(this.#scope);
		return r?.scope === this.#scope ? r : undefined;
	}

	async #register(): Promise<ServiceWorkerRegistration> {
		const { serviceWorker, url, api, icon } = this.#options;
		const script = new URL(serviceWorker, location.href);
		script.searchParams.set('url', url);
		if (api) script.searchParams.set('api', api);
		if (icon) script.searchParams.set('icon', new URL(icon, location.href).href);
		const r = await navigator.serviceWorker.register(script, { scope: this.#scope });
		const worker = r.active ?? r.waiting ?? r.installing;
		if (worker && worker.state !== 'activated') {
			await new Promise<void>((resolve, reject) => {
				const look = () => {
					if (worker.state === 'activated') resolve();
					else if (worker.state === 'redundant') reject(new FluxError('unavailable', 'the service worker did not start'));
				};
				worker.addEventListener('statechange', look);
				look();
			});
		}
		return r;
	}

	#stale(participant: string): boolean {
		const kept = this.#kept();
		return kept !== null && (kept.participant !== participant || (participant !== '' && Date.now() - kept.at > DAY_MS));
	}

	#one<T>(fn: () => Promise<T>): Promise<T> {
		const p = this.#queue.then(fn);
		this.#queue = p.catch(() => {});
		return p;
	}

	#kept(): Kept | null {
		try {
			return JSON.parse(localStorage.getItem(this.#key) ?? 'null') as Kept | null;
		} catch {
			return null;
		}
	}

	#keep(k: Kept | null): void {
		try {
			if (k) localStorage.setItem(this.#key, JSON.stringify(k));
			else localStorage.removeItem(this.#key);
		} catch {
			// No storage: it works until the page is left, and then until the address changes.
		}
	}
}

/**
 * Push messages for the visitor of a board. It asks nobody for anything until
 * `subscribe()`; make it on every page, so that a visitor who turned it on stays reachable.
 *
 * ```ts
 * const push = createPush(flux, { serviceWorker: '/flux-push/flux-push-sw.js', url: '/posts/{room}#{event}' });
 * button.onclick = () => push.subscribe();
 * ```
 */
export function createPush(flux: Flux, options: PushOptions): FluxPush {
	return new FluxPush(flux, options);
}

function supported(): boolean {
	return (
		typeof navigator !== 'undefined' &&
		'serviceWorker' in navigator &&
		typeof PushManager !== 'undefined' &&
		typeof Notification !== 'undefined'
	);
}

/** Whether it is an iPhone or iPad with the site not on the Home Screen, as far as one can tell. */
function installable(): boolean {
	if (typeof navigator === 'undefined') return false;
	const apple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
	return apple && (navigator as { standalone?: boolean }).standalone === false;
}

function anyKept(): boolean {
	try {
		return Object.keys(localStorage).some((k) => k.startsWith(PREFIX));
	} catch {
		return false;
	}
}

function encode(b: ArrayBuffer | null): string {
	return btoa(String.fromCharCode(...new Uint8Array(b ?? new ArrayBuffer(0))))
		.replaceAll('+', '-')
		.replaceAll('/', '_')
		.replaceAll('=', '');
}

function decode(s: string): Uint8Array<ArrayBuffer> {
	return Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
}
