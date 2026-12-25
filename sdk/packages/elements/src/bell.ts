import type { Flux, NotificationLevel, Room } from '@lesomnus/flux';
import { icon } from './composer.ts';
import { type Child, h } from './dom.ts';
import type { RoomElement } from './room.ts';
import type { Strings } from './strings.ts';

/** What the elements use of `@lesomnus/flux-push`, which they do not depend on. */
export interface PushLike {
	status(): Promise<string>;
	subscribe(): Promise<string>;
	unsubscribe(): Promise<string>;
	close?(): void;
}

/** With `auto_follow` a room is followed within a second or so of writing there. */
const FOLLOWED_MS = 2_000;

/** The button for being told of what is new in a room, where the board tells anybody. */
export class Bell {
	readonly #host: RoomElement;
	#flux: Flux | null = null;
	#room: Room | null = null;
	/** Whose answers these are; null for nobody who can be told. */
	#who: string | null = null;
	#turn = 0;
	#is: { following: boolean; level: NotificationLevel; auto: boolean } | null = null;
	#push: string | null = null;
	#busy = false;
	/** They closed the browser's question: it is not put to them again on this page. */
	#declined = false;
	/** They turned the bell off here. */
	#left = false;
	#note: keyof Strings | null = null;
	#timer: ReturnType<typeof setTimeout> | undefined;

	constructor(host: RoomElement) {
		this.#host = host;
	}

	start(flux: Flux, room: Room): void {
		[this.#flux, this.#room] = [flux, room];
		this.#forget(null);
	}

	stop(): void {
		this.#forget(null);
		this.#flux = this.#room = null;
	}

	#forget(who: string | null): void {
		clearTimeout(this.#timer);
		this.#turn++;
		this.#who = who;
		this.#is = this.#push = this.#note = null;
		this.#busy = this.#declined = this.#left = false;
	}

	/** Before each drawing. It opens no session: the bell comes once there is one. */
	look(): void {
		if (!this.#flux) return;
		const { board, participant } = this.#flux.session.getSnapshot();
		const who = board?.features.notifications && participant ? participant.id : null;
		if (who === this.#who) return;
		this.#forget(who);
		if (who) void this.#read();
	}

	async #read(): Promise<void> {
		const turn = ++this.#turn;
		try {
			const [{ level, autoFollow }, following, push] = await Promise.all([
				this.#flux!.notificationPrefs(),
				this.#room!.following(),
				this.#host.push?.status().catch(() => null) ?? null,
			]);
			if (turn !== this.#turn) return;
			this.#is = { following, level, auto: autoFollow };
			this.#push = push;
			this.#host.update();
		} catch {
			// Nobody is told of anything here, such as an anonymous visitor who is another one each time.
		}
	}

	/** The visitor wrote something, which may have them follow the room. */
	wrote(): void {
		if (!this.#who || (this.#is && (this.#is.following || !this.#is.auto))) return;
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => void this.#read(), FOLLOWED_MS);
	}

	get #on(): boolean {
		return this.#is!.following && this.#is!.level === 'all';
	}

	#press(): void {
		if (this.#busy) return;
		const on = !this.#on;
		this.#left = !on;
		this.#note = null;
		// Straight from the click, or browsers do not ask.
		const asked = on && this.#push === 'off' && this.#subscribe();
		if (on) this.#explain();
		this.#do(Promise.all([this.#follow(on), asked]));
	}

	async #follow(on: boolean): Promise<void> {
		const turn = ++this.#turn;
		await (on ? this.#room!.follow() : this.#room!.unfollow());
		let level = this.#is?.level ?? 'all';
		// With any other, following a room tells of nothing.
		if (on && level !== 'all') ({ level } = await this.#flux!.setNotificationLevel('all'));
		if (turn !== this.#turn || !this.#is) return;
		this.#is = { ...this.#is, following: on, level };
		this.#host.say(this.#host.t(on ? 'notifyOn' : 'notifyOff'));
	}

	async #subscribe(): Promise<void> {
		const who = this.#who;
		const status = await this.#host.push!.subscribe();
		if (who !== this.#who) return;
		this.#push = status;
		this.#declined = status === 'off';
		this.#explain();
	}

	#explain(): void {
		this.#note = this.#push === 'denied' ? 'notifyDenied' : this.#push === 'install' ? 'notifyInstall' : null;
	}

	async #unsubscribe(): Promise<void> {
		const who = this.#who;
		const status = await this.#host.push!.unsubscribe();
		if (who === this.#who) this.#push = status;
	}

	#do(work: Promise<unknown>): void {
		this.#busy = true;
		this.#host.act(work.finally(() => (this.#busy = false)).then(() => this.#host.update()));
	}

	/** The button; null where there is nothing to be told of. */
	button(): Child {
		if (!this.#is) return null;
		const label = this.#host.t('notify');
		return h(
			'button',
			{
				key: 'bell',
				type: 'button',
				class: 'icon bell',
				part: 'button bell',
				title: label,
				'aria-label': label,
				'aria-pressed': String(this.#on),
				onclick: () => this.#press(),
			},
			icon('M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15zM10 20.5a2 2 0 0 0 4 0'),
		);
	}

	/** What there is to say about it, below the title. */
	line(): Child {
		if (!this.#is) return null;
		const t = (k: keyof Strings) => this.#host.t(k);
		const link = (k: keyof Strings, work: () => Promise<void>) =>
			h('button', { key: k, type: 'button', class: 'link', part: 'button', onclick: () => !this.#busy && this.#do(work()) }, t(k));
		let what: Child = null;
		if (this.#note) what = t(this.#note);
		else if (this.#on && this.#push === 'off' && !this.#declined) what = link('notifyHere', () => this.#subscribe());
		else if (!this.#on && this.#push === 'on' && this.#left) what = [`${t('notifyStill')} `, link('notifyStop', () => this.#unsubscribe())];
		return what && h('p', { key: 'told', class: 'told muted small', part: 'notice', role: 'status' }, what);
	}
}
