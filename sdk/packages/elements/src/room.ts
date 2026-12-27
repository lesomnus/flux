import {
	type FileLimits,
	type Flux,
	type FluxError,
	type InitialRoom,
	type FileInfo,
	isErased,
	isFluxError,
	type Message,
	type Participant,
	type Poll,
	type Restriction,
	type Room,
	type RoomSnapshot,
	type SessionSnapshot,
} from '@lesomnus/flux';
import { FluxElement } from './base.ts';
import type { Bell } from './bell.ts';
import { Composer } from './composer.ts';
import type { Attachments } from './files.ts';
import { type Child, h, type VNode } from './node.ts';
import type { PollCards } from './poll.ts';
import type { Looks } from './rich.ts';
import type { Strings } from './strings.ts';

const REASONS: Record<string, keyof Strings> = {
	blocked_word: 'errBlockedWord',
	too_many_links: 'errTooManyLinks',
	repeated: 'errRepeated',
	newcomer_link: 'errNewcomerLink',
	challenge: 'errChallenge',
	proof: 'errChallenge',
	reaction_not_allowed: 'errReaction',
	file_type: 'errFileType',
	file_size: 'errFileSize',
	file_count: 'errFileCount',
	file_empty: 'errFileEmpty',
	rate_limited: 'errRateLimited',
	network: 'errNetwork',
	unavailable: 'errNetwork',
	too_large: 'errTooLarge',
	forbidden: 'errForbidden',
	restricted: 'restricted',
	not_member: 'notMember',
};
/** A screen reader is told no more often what came in, and of so many at once each by itself. */
const SPEAK_MS = 5_000;
const SPEAK = 3;
/** How long the pointer rests on a reaction before it is asked who reacted, in ms, and how many are named. */
const REST_MS = 200;
const NAMED = 10;

/** A room on a page: what comments and chat have in common. */
export abstract class RoomElement extends FluxElement {
	/** @internal Not `room`: React sets what an element has a property for in place of the attribute. */
	inRoom: Room | null = null;
	/** @internal */
	state!: RoomSnapshot;
	/** @internal */
	session!: SessionSnapshot;
	/** @internal The form for new messages. */
	main!: Composer;
	/** @internal The message whose text is being changed. */
	editing: { id: string; form: Composer } | null = null;
	/** @internal The message whose further actions are shown. */
	opened: string | null = null;
	/** @internal Counts what a drawn message shows besides itself. */
	version = 0;
	/** @internal Where the board tells of what is new, to who can be told. */
	bell: Bell | null = null;
	#polls: PollCards | null = null;
	#files: Attachments | null = null;
	/** The message for which any emoji is looked for. */
	#picking: string | null = null;
	/** The reaction that is pointed at or has the focus, and whose it is once that was read. */
	#who: { id: string; key: string; of: string; names: string } | null = null;
	/** Lets go of the list of them. */
	#unlook: (() => void) | undefined;
	/** The one that is asked about before it is deleted. */
	#sure: string | null = null;
	#problem: FluxError | null = null;
	#said = { n: 0, text: '' };
	#had: { row: HTMLElement | null } | null = null;
	#came: string[] = [];
	#hush: ReturnType<typeof setTimeout> | undefined;
	#in = '';
	readonly #reported = new Set<string>();

	/** @internal */
	abstract makeMain(): Composer;
	/** @internal Every message that is shown. */
	abstract shown(): Iterable<Message>;

	/** @internal What a server read already. */
	get initial(): InitialRoom | null {
		return null;
	}
	/** @internal And whether nothing of it needs to be read again. */
	fresh = false;

	/** @internal */
	start(flux: Flux): void {
		const name = this.getAttribute('room')!;
		const room = flux.room(name);
		this.main ??= this.makeMain();
		const place = JSON.stringify([this.getAttribute('url'), this.getAttribute('board'), name]);
		if (this.#in !== place) this.main.text = '';
		this.#in = place;
		this.inRoom = room;
		this.editing = this.opened = this.#sure = this.#problem = this.#picking = this.#who = null;
		this.#polls = null;
		this.#reported.clear();
		this.#files = null;
		this.main.uploads = room.uploadList();
		this.onStop(() => {
			this.main.uploads = this.#who = null;
			this.#unlook?.();
		});
		this.onStop(() => {
			clearTimeout(this.#hush);
			this.#hush = undefined;
			this.#came = [];
		});
		this.onStop(() => {
			this.bell?.stop();
			this.bell = null;
		});
		void this.push; // so that a browser that was turned on before stays so
		this.watch(room.state);
		this.watch(flux.session);
		this.watch(flux.proof);
		this.watch(room.wait);
		this.writes();
		this.onStop(flux.emoji.subscribe(() => this.redraw()));
		this.fresh = this.initial !== null && room.prime(this.initial);
		if (!this.fresh) room.info().catch(() => {}); // the state has the error
	}

	/** @internal */
	override beforeDraw(): void {
		const had = this.shadowRoot?.activeElement ?? null;
		this.#had = had && { row: had.closest<HTMLElement>('.message') };
		if (!this.inRoom) return;
		this.state = this.inRoom.state.getSnapshot();
		this.session = this.flux?.session.getSnapshot() ?? this.session;
		const { board, participant } = this.session;
		if (!this.bell && this.flux && board?.features.notifications && participant) {
			const bell = this.use('bell');
			if (bell) {
				this.bell = new bell.Bell(this);
				this.bell.start(this.flux, this.inRoom);
			}
		}
		this.bell?.look();
	}

	/** @internal */
	override drawn(): void {
		// What had the focus is gone, such as a button that was pressed: the keyboard goes on near it.
		if (this.#had && !this.shadowRoot!.activeElement) (this.#had.row?.isConnected ? this.#had.row : this.resting())?.focus({ preventScroll: true });
		this.main?.fit();
		this.editing?.form.fit();
	}

	/** @internal Where the focus goes when what had it is gone, and its message too. */
	resting(): HTMLElement | null {
		return null;
	}

	/** @internal What may be attached here. */
	get limits(): FileLimits | null {
		return this.flux?.session.getSnapshot().board?.files ?? null;
	}

	/** @internal The visitor is about to write: who they are is needed then, and what they may attach. */
	interested(form: Composer): void {
		this.#asking = form;
		this.writes();
		if (this.flux?.session.getSnapshot().status === 'idle') this.flux.open().catch(() => {});
	}

	/** @internal They write: work that is asked of the device is begun, to be done by the time they send it. */
	begun(): void {
		const { flux } = this;
		flux?.open().then(
			() => {
				if (flux.proof.getSnapshot().kind === 'pow') flux.prove().catch(() => {});
			},
			() => {},
		);
	}

	/** Where the visitor wrote last. */
	#asking: Composer | null = null;

	/** @internal That it is being checked who writes, in the form that asked for it or else in the first. */
	checks(form: Composer | null): Child {
		const asking = this.state.canWrite ? (this.#asking && this.byId(this.#asking.options.id) ? this.#asking : this.main) : null;
		const { status, kind, progress } = this.flux?.proof.getSnapshot() ?? {};
		if (status !== 'working' || asking !== form) return null;
		return h(
			'div',
			{ key: 'checks', class: 'wide checks small', part: 'checking' },
			h('span', { id: 'checking', role: 'status' }, this.t(kind === 'pow' ? 'checking' : 'checkingCaptcha')),
			kind === 'pow'
				? h('progress', { value: progress, 'aria-labelledby': 'checking' })
				: [h('slot', { name: 'captcha' }), this.dismiss && this.button('cancel', () => this.dismiss?.())],
		);
	}

	/** @internal How long the visitor has to wait before the next message, in words; null when they need not. */
	get waits(): string | null {
		const left = this.inRoom?.wait.getSnapshot() ?? 0;
		return left > 0 ? this.t(this.state.wait?.reason === 'daily' ? 'dailyWait' : 'slowWait', { time: this.lasts(left) }) : null;
	}

	/** @internal What to know of slow mode. */
	paces(): Child {
		const { slowMode } = this.state;
		const text = this.waits ?? (slowMode > 0 && this.t('slowMode', { time: this.lasts(slowMode) }));
		// It would be read out every second.
		return text && h('p', { key: 'paces', class: 'wide muted small', part: 'pace' }, text);
	}

	/** @internal Tells the page of an error. */
	failed(error: FluxError): void {
		this.tell('flux-error', { error });
	}

	/** @internal Takes away the message that failed for this. */
	drop(error: FluxError): void {
		for (const m of this.shown()) if (m.error === error) this.inRoom?.discard(m.id);
	}

	/** @internal Does something, and shows the error when it fails. */
	act(work: Promise<unknown> | undefined): void {
		this.#problem = null;
		this.version++;
		work?.then(
			() => {},
			(e: unknown) => {
				if (isFluxError(e, 'aborted') || isFluxError(e, 'closed')) return;
				this.#problem = e as FluxError;
				this.failed(e as FluxError);
				this.update();
			},
		);
		this.update();
	}

	/** @internal Has a screen reader say it. */
	say(text: string): void {
		this.#said = { n: this.#said.n + 1, text };
		this.update();
	}

	/** @internal Has a screen reader say what others wrote, or in a busy room how much it was: `many` with `{n}`. */
	arrived(text: string, many: keyof Strings): void {
		this.#came.push(text.slice(0, 300));
		if (this.#hush !== undefined) return;
		const speak = () => {
			this.#hush = undefined;
			const came = this.#came.splice(0);
			if (came.length === 0) return;
			this.say(came.length <= SPEAK ? came.join('\n') : this.t(many, { n: this.number(came.length) }));
			this.#hush = setTimeout(speak, SPEAK_MS);
		};
		speak();
	}

	/** @internal In words for the visitor. */
	explain(error: FluxError | null): string {
		if (!error) return this.t('errOther');
		if (error.code === 'muted' || error.code === 'banned') return this.#refusal(error.code, error.until ?? null);
		// The site has something to say about it.
		if (error.reason === 'rejected') return error.message;
		return this.t(REASONS[error.reason ?? ''] ?? REASONS[error.code] ?? 'errOther');
	}

	#refusal(code: Restriction['code'], until: string | null): string {
		if (code === 'restricted' || code === 'blocked') return this.t(code);
		const time = until && this.when(until, { dateStyle: 'medium', timeStyle: 'short' });
		return time ? this.t(`${code}Until`, { time }) : this.t(code);
	}

	/** @internal The form, or why there is none. */
	form(): Child {
		const { info, canWrite, closed, restriction } = this.state;
		if (canWrite) return this.main.view();
		if (!info) return null;
		const { participant } = this.session;
		if (!closed && !restriction && info.write === 'users' && participant?.kind !== 'user') {
			// The site may put its own link in the slot.
			return h('div', { key: 'notice', class: 'notice', part: 'notice' }, h('slot', { name: 'sign-in' }, this.t('signIn')));
		}
		const why = closed ? this.t('closed') : restriction ? this.#refusal(restriction.code, restriction.until) : this.t('readOnly');
		return h('p', { key: 'notice', class: 'notice', part: 'notice', role: 'status' }, why, this.beside(restriction));
	}

	/** @internal What goes with the reason why there is no form. */
	beside(_: Restriction | null): Child {
		return null;
	}

	/** @internal What is there in place of a room that is not for the visitor. */
	shut(): VNode {
		return h(
			'div',
			{ key: 'shut', id: 'shut', class: 'notice', part: 'notice', role: 'status', tabindex: -1 },
			h('p', null, this.t('notMember')),
			this.session.participant?.kind !== 'user' && h('slot', { name: 'sign-in' }),
		);
	}

	/** @internal Whether the visitor is not let in. */
	get isShut(): boolean {
		return this.state.error?.code === 'not_member';
	}

	/** @internal Something that messages are drawn with is another. */
	override redraw(): void {
		this.version++;
		this.update();
	}

	/** @internal Whether the visitor may vote. */
	get votes(): boolean {
		return this.state.canVote;
	}

	/** @internal Whether the visitor may make a poll. */
	get asks(): boolean {
		return this.state.canPoll;
	}

	/** @internal */
	get moderates(): boolean {
		return this.session.participant?.roles?.includes('moderator') ?? false;
	}

	/** @internal What went wrong last, and what a screen reader is told. */
	notes(): Child {
		return [
			this.#problem && h('p', { key: 'problem', class: 'error small', part: 'error', role: 'alert' }, this.explain(this.#problem)),
			this.checks(null),
			h('div', { key: 'said', class: 'sr', 'aria-live': 'polite' }, h('span', { key: String(this.#said.n) }, this.#said.text)),
		];
	}

	/** @internal Whoever wrote something that is shown, to be mentioned. */
	people(): Participant[] {
		const me = this.session.participant?.id;
		const found = new Map<string, Participant>();
		for (const { sender } of this.shown()) if (sender?.name && sender.kind !== 'system' && sender.id !== me && !isErased(sender) && !this.flux?.blocks.has(sender.id)) found.set(sender.id, sender);
		return [...found.values()];
	}

	// Pieces of a message.

	/** The image of an emoji. They are read when a message first has one. */
	readonly #emoji = (name: string): string | undefined => {
		this.#own();
		return this.flux?.emoji.url(name);
	};

	get #looks(): Looks {
		return {
			content: this.state.content,
			emoji: this.#emoji,
			name: (id) => {
				for (const { sender } of this.shown()) if (sender?.id === id) return this.nameOf(sender);
				return this.t('someone');
			},
		};
	}

	/** Whether there may be more to a text than what it says. */
	#marked(body: string): boolean {
		return /https?:\/\/|<@|:\w+:/i.test(body) || (this.state.content?.format === 'markdown' && /[*_~|`[\\\n]|^\s*[>+\-\d]/.test(body));
	}

	#poll(m: Message, poll: Poll): Child {
		const part = this.use('poll');
		return part && (this.#polls ??= new part.PollCards(this)).view(m, poll);
	}

	#file(f: FileInfo): Child {
		const part = this.use('files');
		return part ? (this.#files ??= new part.Attachments(this)).view(f) : h('span', { key: f.id, class: 'file muted' }, f.name);
	}

	/** @internal A text in one line, without its marks. */
	plain(body: string): string {
		return this.#marked(body) ? (this.use('rich')?.plain(body, this.#looks) ?? body) : body;
	}

	/** @internal A reaction, or what is picked: its image where it has one. */
	key(key: string): Child {
		const name = /^:(\w+):$/.exec(key)?.[1];
		return name ? (this.use('rich')?.emoji(name, this.#emoji(name)) ?? key) : key;
	}

	/** @internal What can be put into a text. */
	inserts(id: string, pick: (key: string) => void): Child {
		const { picker, pickable } = this.use('rich') ?? {};
		return picker && pickable && picker(id, this.t('emoji'), pickable(this.#own(), null), (k) => this.key(k), (key) => this.t('insert', { key }), pick);
	}

	#own(): readonly { name: string }[] {
		const emoji = this.flux?.emoji;
		// Not while it is drawn, since it is drawn again for what comes of it.
		if (emoji?.getSnapshot().status === 'idle') queueMicrotask(() => void emoji.load());
		return emoji?.getSnapshot().emoji ?? [];
	}

	/** @internal Where nothing else marks it: whoever is a machine may have any name. */
	called(p: Participant | null): string {
		return p?.kind === 'system' ? `${this.nameOf(p)} (${this.t('system')})` : this.nameOf(p);
	}

	/** @internal */
	erased(p: Participant | null): boolean {
		return isErased(p);
	}

	/** @internal */
	nameOf(p: Participant | null): string {
		return isErased(p) ? this.t('erased') : p?.name || this.t('someone');
	}

	/** @internal */
	avatar(m: Message): VNode {
		return this.picture(m.sender, this.nameOf(m.sender));
	}

	/** @internal Who, and when as `time` says it. */
	head(m: Message, time: string): VNode {
		return h(
			'div',
			{ class: 'row' },
			h('span', { class: 'who', part: 'author', dir: 'auto' }, this.nameOf(m.sender)),
			m.mine && h('span', { class: 'badge', part: 'badge' }, this.t('you')),
			m.sender?.kind === 'staff' && h('span', { class: 'badge', part: 'badge' }, this.t('staff')),
			m.sender?.kind === 'system' && h('span', { class: 'badge', part: 'badge' }, this.t('system')),
			h('time', { datetime: m.ts, title: this.when(m.ts, { dateStyle: 'full', timeStyle: 'short' }) }, time),
			m.edited && !m.redacted && h('span', { class: 'muted small' }, `(${this.t('edited')})`),
		);
	}

	/** @internal The text, or what is there in its place. */
	body(m: Message): Child {
		if (this.editing?.id === m.id) return this.editing.form.view();
		const state = (text: string) => h('p', { key: 'state', class: 'state' }, text);
		// It has no text any more, and counts as redacted.
		if (m.status === 'rejected') return [state(this.t('rejected')), this.button('dismiss', () => this.inRoom?.discard(m.id))];
		if (m.redacted) return state(this.t('deleted'));
		if (m.hidden && !m.mine) return state(this.t('hidden'));
		if (m.blocked) return h('div', { key: 'state', class: 'row' }, state(this.t('blockedMessage')), this.button('unblock', () => this.act(this.flux?.blocks.unblock(m.sender!.id))));
		return [
			m.body && h('div', { key: 'body', class: 'body', part: 'body', dir: 'auto' }, this.#marked(m.body) ? (this.use('rich')?.rich(m.body, this.#looks) ?? m.body) : m.body),
			m.poll && this.#poll(m, m.poll),
			m.files.length > 0 &&
				h(
					'div',
					{ key: 'files', class: 'files', part: 'files' },
					m.files.map((f) => this.#file(f)),
				),
			m.previews.length > 0 && h('div', { key: 'previews', class: 'previews', part: 'previews' }, m.previews.map((p) => this.use('rich')?.card(p))),
			m.hidden && state(this.t('hiddenMine')),
			m.status === 'held' && [state(this.t('held')), this.button('withdraw', () => this.act(this.inRoom?.redact(m)))],
			m.status === 'pending' && [
				h('p', { key: 'sending', class: 'sr' }, this.t('sending')),
				m.files.some((f) => f.upload) && this.button('cancel', () => this.inRoom?.discard(m.id)),
			],
			m.status === 'failed' &&
				h(
					'div',
					{ key: 'failed', class: 'row' },
					h('span', { class: 'error small' }, `${this.t('failed')} ${this.explain(m.error)}`),
					this.button('tryAgain', () => this.act(this.inRoom?.retry(m.id))),
					this.button('dismiss', () => this.inRoom?.discard(m.id)),
				),
		];
	}

	/** @internal */
	button(text: keyof Strings, onclick: () => void, more: Record<string, unknown> = {}): VNode {
		return h('button', { key: text, type: 'button', class: 'link', part: 'button', onclick, ...more }, this.t(text));
	}

	/** Shows who reacted, while a reaction is pointed at or has the focus. It is read then and not before. */
	#ask(m: Message, key: string): void {
		const was = this.#who?.id === m.id && this.#who.key === key ? this.#who : null;
		const of = `${m.reactions[key]} ${m.myReactions.includes(key)}`;
		if (was?.of === of) return;
		const who = (this.#who = { id: m.id, key, of, names: was?.names ?? '' });
		setTimeout(() => {
			if (this.#who !== who || !this.inRoom) return;
			this.#unlook?.();
			const list = this.inRoom.reactorList(m, { key, limit: NAMED });
			const show = () => {
				const { status, reactors } = list.getSnapshot();
				if (status !== 'ready') return; // when it cannot be read, it is no loss
				const me = this.session.participant?.id;
				const named = reactors.slice(0, NAMED);
				const names = named.map((r) => (r.participant.id === me ? this.t('you') : this.called(r.participant))).join(', ');
				const more = m.reactions[key]! - named.length;
				const text = names && more > 0 ? this.t('reactedMore', { names, n: this.number(more) }) : names;
				if (text === who.names) return;
				who.names = text;
				this.redraw();
			};
			this.#unlook = list.subscribe(show);
			void list.load();
			show();
		}, REST_MS);
	}

	#unask(): void {
		const shown = this.#who?.names;
		this.#who = null;
		this.#unlook?.();
		this.#unlook = undefined;
		if (shown) this.redraw();
	}

	/** @internal The reactions that a message has, and with `all` those one can add. */
	chips(m: Message, all: boolean): Child[] {
		if (m.redacted || m.blocked || m.status !== 'sent') return [];
		const only = this.state.content?.reactions;
		const taken = (key: string) => !only || only.includes(key) || (only.includes(':*:') && /^:\w+:$/.test(key));
		const wanted = (this.getAttribute('reactions') ?? '👍 ❤️ 😂 🎉').split(/\s+/).filter((k) => k && taken(k));
		// None of the usual ones: then the first that it takes.
		const offered = wanted.length > 0 || !only ? wanted : only.filter((k) => k !== ':*:').slice(0, 4);
		const has = Object.keys(m.reactions).filter((k) => m.reactions[k]! > 0);
		const keys = all ? [...new Set([...offered, ...has])] : [...offered.filter((k) => has.includes(k)), ...has.filter((k) => !offered.includes(k))];
		let names = '';
		const chips: Child[] = keys.map((key) => {
			const n = m.reactions[key] ?? 0;
			const mine = m.myReactions.includes(key);
			// One that the board does not take any more can still be taken back.
			const able = this.state.canReact && (taken(key) || mine);
			const told = this.#who?.id === m.id && this.#who.key === key;
			// Somebody reacted, or took it back, while it is looked at.
			if (told) queueMicrotask(() => this.#who?.id === m.id && this.#who.key === key && (n > 0 ? this.#ask(m, key) : this.#unask()));
			if (told && n > 0) names = this.#who!.names;
			const ask = n > 0 ? () => this.#ask(m, key) : undefined;
			const unask = () => this.#unask();
			return h(
				'button',
				{
					key: `chip ${key}`,
					type: 'button',
					class: 'chip',
					part: 'reaction',
					'aria-pressed': String(mine),
					'aria-label': n > 0 ? this.t('reacted', { key, n: this.number(n) }) : this.t('reactWith', { key }),
					'aria-describedby': told && n > 0 && names ? `who-${m.id}` : undefined,
					// Whoever may not react may still look who did, and a disabled button takes no focus.
					disabled: !able && n === 0,
					'aria-disabled': !able && n > 0 ? 'true' : undefined,
					onclick: () => void (able && this.act(this.inRoom?.toggleReaction(m, key))),
					onmouseenter: ask,
					onfocus: ask,
					onmouseleave: unask,
					onblur: unask,
					// Were it to return false, Enter would press nothing.
					onkeydown: (e: KeyboardEvent) => void (e.key === 'Escape' && unask()),
				},
				this.key(key),
				n > 0 && ` ${this.number(n)}`,
			);
		});
		if (names) chips.push(h('div', { key: 'who', id: `who-${m.id}`, class: 'tip', part: 'reactors', role: 'tooltip' }, this.key(this.#who!.key), ` ${names}`));
		if (!all) return chips;
		const { picker, pickable } = this.use('rich') ?? {};
		if (!picker || !pickable) return chips;
		const any = pickable(this.#own(), only).filter((k) => !keys.includes(k));
		if (any.length === 0) return chips;
		const open = this.#picking === m.id;
		const pick = (key: string) => {
			this.#picking = null;
			this.act(this.inRoom?.react(m, key));
			this.focusOn(`any-${m.id}`);
		};
		const more = h(
			'button',
			{
				key: 'any',
				id: `any-${m.id}`,
				type: 'button',
				class: 'chip',
				part: 'reaction',
				'aria-label': this.t('moreReactions'),
				'aria-expanded': String(open),
				onclick: () => {
					this.#picking = open ? null : m.id;
					this.version++;
					this.focusOn(open ? `any-${m.id}` : `pick-${m.id}`);
				},
			},
			'+',
		);
		return [...chips, more, open && picker(`pick-${m.id}`, this.t('moreReactions'), any, (k) => this.key(k), (key) => this.t('reactWith', { key }), pick)];
	}

	/** @internal What can be done with a message that is there. */
	actions(m: Message, reply?: () => void): Child[] {
		if (m.redacted || m.blocked || m.status !== 'sent') return [];
		const { canWrite, canPin, pins } = this.state;
		const pinned = pins.some((p) => p.id === m.id);
		const erase = () => {
			this.#sure = null;
			this.act(this.inRoom?.redact(m));
		};
		if (this.#sure === m.id) {
			return [
				h('span', { key: 'sure', class: 'small' }, this.t('deleteSure')),
				this.button('delete', erase, { key: 'yes', id: `yes-${m.id}`, class: 'link danger' }),
				this.button('cancel', () => {
					this.#sure = null;
					this.version++;
					this.focusOn(`delete-${m.id}`);
				}),
			];
		}
		return [
			reply && canWrite && this.button('reply', reply),
			canPin && !m.hidden && this.button(pinned ? 'unpin' : 'pin', () => this.act(pinned ? this.inRoom?.unpin(m) : this.inRoom?.pin(m))),
			m.mine && canWrite && !m.poll && this.button('edit', () => this.#edit(m)),
			(m.mine || this.moderates) &&
				this.button(
					'delete',
					() => {
						this.#sure = m.id;
						this.version++;
						this.focusOn(`yes-${m.id}`);
					},
					{ id: `delete-${m.id}` },
				),
			!m.mine &&
				!m.hidden &&
				(this.#reported.has(m.id)
					? h('span', { key: 'reported', class: 'muted small' }, this.t('reported'))
					: this.button('report', () => this.#report(m))),
		];
	}

	#report(m: Message): void {
		const asked = this.inRoom?.report(m).then(() => {
			this.#reported.add(m.id);
			this.version++;
			this.say(this.t('reported'));
		});
		this.act(asked);
	}

	#edit(m: Message): void {
		const over = () => {
			this.editing = null;
			this.version++;
			this.update();
		};
		const { inRoom: room } = this;
		const form = new Composer(this, {
			id: `edit-${m.id}`,
			label: () => this.t('edit'),
			free: true,
			button: () => this.t('save'),
			enter: this.main.options.enter ?? false,
			text: m.body,
			cancel: over,
			// What the site keeps in `content` would be lost with a new text.
			submit: async ({ body }) => {
				const e = await room!.edit(m, { body, ...(m.content === null ? {} : { content: m.content }) });
				over();
				if (e.held) this.say(this.t('editHeld'));
			},
		});
		this.editing = { id: m.id, form };
		this.opened = null;
		this.focusOn(form.options.id);
	}
}
