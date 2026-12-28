import type { MessageInitShape } from '@bufbuild/protobuf';
import { Anonymity, type Board, BodyFormat, DirectFrom, DirectStaff, ModerationMode, NotifyLevel, Pinners, Pollers, PresenceList, Preset, PreviewImages, Reporters, RoomAccess, RoomMakers, Who } from '../gen/app/board_pb.js';
import type { BoardUpdateRequestSchema } from '../gen/app/board_svc_pb.js';
import { t } from './i18n/index.ts';

export const ageUnits = { days: 86_400, hours: 3600, minutes: 60, seconds: 1 } as const;
export const byteUnits = { GiB: 2 ** 30, MiB: 2 ** 20, KiB: 1024, bytes: 1 } as const;

/** A board as its form holds it: numbers are what was typed, and empty is no bound. */
export interface Draft {
	alias: string;
	name: string;
	desc: string;
	preset: Preset;
	anonymity: Anonymity;
	publicRead: boolean;
	/** Whether readers are told the site's own ids of its users. */
	userIds: boolean;
	write: Who;
	react: Who;
	/** Of those who may write. */
	pin: Pinners;
	origins: string;
	age: string;
	ageUnit: keyof typeof ageUnits;
	events: string;
	bytes: string;
	bytesUnit: keyof typeof byteUnits;
	typing: boolean;
	presence: boolean;
	/** Who is here, by name. All but off have the count as well. */
	presenceList: PresenceList;
	roomList: boolean;
	search: boolean;
	/** Rates as the server writes them, `120/m:20`; empty is its default. */
	participantRate: string;
	roomRate: string;
	mode: ModerationMode;
	reports: Reporters;
	/** Reports that hide a message, and links it may have; empty is never and any number. */
	hideAfter: string;
	maxLinks: string;
	/** A rate; empty is as often as they like. */
	repeat: string;
	files: boolean;
	/** Empty is the server's default, as it is for the count and the types. */
	fileSize: string;
	fileSizeUnit: keyof typeof byteUnits;
	fileCount: string;
	fileTypes: string;
	upload: Who;
	notifications: boolean;
	level: NotifyLevel;
	autoFollow: boolean;
	/** Empty is the server's default, here and below. */
	window: string;
	windowUnit: keyof typeof ageUnits;
	pause: string;
	pauseUnit: keyof typeof ageUnits;
	daily: string;
	snippet: boolean;
	digestHour: number;
	format: BodyFormat;
	/** Whether markdown shows images by their URL. */
	images: boolean;
	previews: number;
	previewImages: PreviewImages;
	polls: Pollers;
	vote: Who;
	/** Keys that may be reacted with; empty is any. */
	reactions: string;
	/** Of rooms that do not say. */
	access: RoomAccess;
	makers: RoomMakers;
	/** How many one participant owns; empty is the server's default, as for the people of a conversation. */
	ownRooms: string;
	directFrom: DirectFrom;
	directAnonymous: boolean;
	directPeople: string;
	directStaff: DirectStaff;
}

/** What the control plane fills in for a board that does not say. */
export const fileDefaults = { size: 10, count: 10, types: ['image/*', 'audio/*', 'video/*', 'application/pdf', 'text/plain'] };
export const notifyDefaults = { window: 60, pause: 600, daily: 20 };
export const memberDefaults = { rooms: 20, people: 8 };
export const mostFileSize = 5 * 2 ** 30;
export const mostFiles = 20;

export function newDraft(): Draft {
	return {
		alias: '',
		name: '',
		desc: '',
		preset: Preset.COMMENTS,
		anonymity: Anonymity.BOARD,
		publicRead: false,
		userIds: false,
		write: Who.ANYONE,
		react: Who.ANYONE,
		pin: Pinners.WRITERS,
		origins: '',
		age: '',
		ageUnit: 'days',
		events: '',
		bytes: '',
		bytesUnit: 'MiB',
		typing: false,
		presence: false,
		presenceList: PresenceList.OFF,
		roomList: false,
		search: false,
		participantRate: '',
		roomRate: '',
		mode: ModerationMode.NONE,
		reports: Reporters.ANYONE,
		hideAfter: '',
		maxLinks: '',
		repeat: '',
		files: false,
		fileSize: String(fileDefaults.size),
		fileSizeUnit: 'MiB',
		fileCount: String(fileDefaults.count),
		fileTypes: fileDefaults.types.join('\n'),
		upload: Who.USERS,
		notifications: false,
		level: NotifyLevel.ALL,
		autoFollow: false,
		window: '1',
		windowUnit: 'minutes',
		pause: '10',
		pauseUnit: 'minutes',
		daily: String(notifyDefaults.daily),
		snippet: false,
		digestHour: 0,
		format: BodyFormat.MARKDOWN,
		images: false,
		previews: 0,
		previewImages: PreviewImages.LINK,
		polls: Pollers.OFF,
		vote: Who.USERS,
		reactions: '',
		access: RoomAccess.OPEN,
		makers: RoomMakers.OFF,
		ownRooms: String(memberDefaults.rooms),
		directFrom: DirectFrom.OFF,
		directAnonymous: false,
		directPeople: String(memberDefaults.people),
		directStaff: DirectStaff.REPORTED,
	};
}

export function draftOf(b: Board): Draft {
	const [age, ageUnit] = inUnits(b.retention?.maxAgeSeconds ?? 0, ageUnits, 'days');
	const [bytes, bytesUnit] = inUnits(Number(b.retention?.maxBytes ?? 0n), byteUnits, 'MiB');
	const [fileSize, fileSizeUnit] = inUnits(Number(b.files?.maxBytes || fileDefaults.size * byteUnits.MiB), byteUnits, 'MiB');
	const [window, windowUnit] = inUnits(b.notifications?.windowSeconds || notifyDefaults.window, ageUnits, 'minutes');
	const [pause, pauseUnit] = inUnits(b.notifications?.pauseSeconds || notifyDefaults.pause, ageUnits, 'minutes');
	return {
		alias: b.alias,
		name: b.name,
		desc: b.desc,
		preset: b.preset,
		anonymity: b.anonymity,
		publicRead: b.publicRead,
		userIds: b.userIds,
		write: b.write,
		react: b.react,
		pin: b.pin || Pinners.WRITERS,
		origins: b.origins?.items.join('\n') ?? '',
		age,
		ageUnit,
		events: b.retention?.maxEvents ? String(b.retention.maxEvents) : '',
		bytes,
		bytesUnit,
		typing: b.features?.typing ?? false,
		presence: b.features?.presence ?? false,
		presenceList: b.presenceList || PresenceList.OFF,
		roomList: b.features?.roomList ?? false,
		search: b.features?.search ?? false,
		participantRate: b.limits?.participant ?? '',
		roomRate: b.limits?.room ?? '',
		mode: b.moderation?.mode || ModerationMode.NONE,
		reports: b.moderation?.reports || Reporters.ANYONE,
		hideAfter: b.moderation?.hideAfter ? String(b.moderation.hideAfter) : '',
		maxLinks: b.moderation?.maxLinks ? String(b.moderation.maxLinks) : '',
		repeat: b.moderation?.repeat === 'off' ? '' : (b.moderation?.repeat ?? ''),
		files: b.features?.files ?? false,
		fileSize,
		fileSizeUnit,
		fileCount: String(b.files?.maxCount || fileDefaults.count),
		fileTypes: (b.files?.types.length ? b.files.types : fileDefaults.types).join('\n'),
		upload: b.files?.upload || Who.USERS,
		notifications: b.features?.notifications ?? false,
		level: b.notifications?.level || NotifyLevel.ALL,
		autoFollow: b.notifications?.autoFollow ?? false,
		window,
		windowUnit,
		pause,
		pauseUnit,
		daily: String(b.notifications?.daily || notifyDefaults.daily),
		snippet: b.notifications?.snippet ?? false,
		digestHour: b.notifications?.digestHour ?? 0,
		format: b.content?.format || BodyFormat.MARKDOWN,
		images: b.content?.images ?? false,
		previews: b.content?.previews ?? 0,
		previewImages: b.content?.previewImages || PreviewImages.LINK,
		polls: b.content?.polls || Pollers.OFF,
		vote: b.content?.vote || Who.USERS,
		reactions: b.content?.reactions.join(' ') ?? '',
		access: b.memberRooms?.access || RoomAccess.OPEN,
		makers: b.memberRooms?.create || RoomMakers.OFF,
		ownRooms: String(b.memberRooms?.max || memberDefaults.rooms),
		directFrom: b.direct?.from || DirectFrom.OFF,
		directAnonymous: b.direct?.anonymous ?? false,
		directPeople: String(b.direct?.maxPeople || memberDefaults.people),
		directStaff: b.direct?.staff || DirectStaff.REPORTED,
	};
}

/** The number in the largest unit that leaves nothing over. */
function inUnits<U extends string>(n: number, units: Record<U, number>, none: U): [string, U] {
	if (!n) return ['', none];
	for (const [unit, of] of Object.entries(units) as [U, number][]) if (n % of === 0) return [String(n / of), unit];
	return [String(n), none];
}

export type Mistakes = Partial<Record<keyof Draft, string>>;

const uint32 = 2 ** 32 - 1;

export function mistakes(d: Draft): Mistakes {
	const m: Mistakes = {};
	if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(d.alias)) m.alias = t.form.badAlias;
	const bound = (field: 'age' | 'events' | 'bytes' | 'hideAfter' | 'maxLinks', unit: number, max: number) => {
		const v = d[field].trim();
		if (!v) return;
		if (!/^\d+$/.test(v) || Number(v) === 0) m[field] = t.form.badNumber;
		else if (Number(v) * unit > max) m[field] = t.form.tooMuch;
	};
	bound('age', ageUnits[d.ageUnit], uint32);
	bound('events', 1, uint32);
	bound('bytes', byteUnits[d.bytesUnit], Number.MAX_SAFE_INTEGER);
	bound('hideAfter', 1, 1_000_000);
	bound('maxLinks', 1, 1_000_000);
	const upTo = (field: 'fileSize' | 'fileCount' | 'window' | 'pause' | 'daily' | 'ownRooms' | 'directPeople', unit: number, max: number, text: string) => {
		const v = d[field].trim();
		if (v && (!/^\d+$/.test(v) || Number(v) === 0 || Number(v) * unit > max)) m[field] = text;
	};
	if (d.notifications) {
		upTo('window', ageUnits[d.windowUnit], 3600, t.form.badWindow);
		upTo('pause', ageUnits[d.pauseUnit], 86_400, t.form.badPause);
		upTo('daily', 1, 1000, t.form.badDaily);
	}
	if (d.makers !== RoomMakers.OFF) upTo('ownRooms', 1, 10_000, t.form.badOwnRooms);
	if (d.directFrom !== DirectFrom.OFF) {
		upTo('directPeople', 1, 20, t.form.badPeople);
		if (d.directPeople.trim() === '1') m.directPeople = t.form.badPeople;
	}
	if (d.files) {
		upTo('fileSize', byteUnits[d.fileSizeUnit], mostFileSize, t.form.badFileSize);
		upTo('fileCount', 1, mostFiles, t.form.badFileCount);
		const type = words(d.fileTypes).find((v) => !/^(\*\/\*|[a-z0-9][a-z0-9!#$&^_.+-]*\/(\*|[a-z0-9][a-z0-9!#$&^_.+-]*))$/i.test(v));
		if (type) m.fileTypes = t.form.badFileType(type);
		else if (words(d.fileTypes).length > 100) m.fileTypes = t.form.tooManyFileTypes;
	}
	const bad = origins(d).find((o) => !/^https?:\/\/[^/?#\s]+$/i.test(o));
	if (bad) m.origins = t.form.badOrigin(bad);
	else if (origins(d).length > 100) m.origins = t.form.tooManyOrigins;
	const key = words(d.reactions).find((v) => new TextEncoder().encode(v).length > 64);
	if (key) m.reactions = t.form.badReaction(key);
	else if (words(d.reactions).length > 100) m.reactions = t.form.tooManyReactions;
	for (const k of ['participantRate', 'roomRate', 'repeat'] as const) if (!isRate(d[k].trim())) m[k] = t.form.badRate;
	return m;
}

/** What the control plane takes for a rate. */
export function isRate(v: string): boolean {
	if (v === '' || v === 'off') return true;
	const [, n, burst] = /^([1-9]\d{0,6})\/[smh](?::([1-9]\d{0,6}))?$/.exec(v) ?? [];
	return n !== undefined && Number(n) <= 1_000_000 && Number(burst ?? 1) <= 1_000_000;
}

function origins(d: Draft): string[] {
	return words(d.origins).map((v) => v.replace(/\/$/, ''));
}

const words = (v: string) => v.split(/[\s,]+/).filter(Boolean);

const n = (v: string) => Number(v.trim() || 0);
const retention = (d: Draft) => ({ maxAgeSeconds: n(d.age) * ageUnits[d.ageUnit], maxEvents: n(d.events), maxBytes: BigInt(n(d.bytes) * byteUnits[d.bytesUnit]) });
const features = (d: Draft) => ({ typing: d.typing, presence: d.presence, roomList: d.roomList, files: d.files, search: d.search, notifications: d.notifications });
const limits = (d: Draft) => ({ participant: d.participantRate.trim(), room: d.roomRate.trim() });
const moderation = (d: Draft) => ({ mode: d.mode, reports: d.reports, hideAfter: n(d.hideAfter), maxLinks: n(d.maxLinks), repeat: d.repeat.trim() || 'off' });
// While they are off, what is typed of them is not looked at, nor sent.
const files = (d: Draft) => ({ maxBytes: BigInt(n(d.fileSize) * byteUnits[d.fileSizeUnit]), maxCount: n(d.fileCount), types: words(d.fileTypes), upload: d.upload });
const notifications = (d: Draft) => ({ level: d.level, autoFollow: d.autoFollow, windowSeconds: n(d.window) * ageUnits[d.windowUnit], pauseSeconds: n(d.pause) * ageUnits[d.pauseUnit], daily: n(d.daily), snippet: d.snippet, digestHour: d.digestHour });
const content = (d: Draft) => ({ format: d.format, images: d.images, previews: d.previews, previewImages: d.previewImages, polls: d.polls, vote: d.vote, reactions: [...new Set(words(d.reactions))] });

// What is not looked at while it is off is as it was, or the server's default.
const sane = (v: string, least: number, most: number) => (/^\d+$/.test(v.trim()) && n(v) >= least && n(v) <= most ? n(v) : 0);
const memberRooms = (d: Draft) => ({ access: d.access, create: d.makers, max: sane(d.ownRooms, 1, 10_000) });
const direct = (d: Draft) => ({ from: d.directFrom, anonymous: d.directAnonymous, maxPeople: sane(d.directPeople, 2, 20), staff: d.directStaff });

export function toAdd(d: Draft) {
	const { alias, name, desc, preset, anonymity, publicRead, userIds, write, react, pin, presenceList } = d;
	return { alias, name, desc, preset, anonymity, publicRead, userIds, write, react, pin, presenceList, origins: { items: origins(d) }, retention: retention(d), features: features(d), limits: limits(d), moderation: moderation(d), content: content(d), memberRooms: memberRooms(d), direct: direct(d), ...(d.files ? { files: files(d) } : {}), ...(d.notifications ? { notifications: notifications(d) } : {}) };
}

/** What of a board the draft changes; undefined when that is nothing. */
export function toUpdate(from: Board, d: Draft): MessageInitShape<typeof BoardUpdateRequestSchema> | undefined {
	const was = draftOf(from);
	const v: Record<string, unknown> = {};
	for (const k of ['alias', 'name', 'desc', 'preset', 'anonymity', 'publicRead', 'userIds', 'write', 'react', 'pin', 'presenceList'] as const) if (d[k] !== was[k]) v[k] = d[k];
	const same = (a: unknown, b: unknown) => JSON.stringify(a, (_, x) => (typeof x === 'bigint' ? String(x) : x)) === JSON.stringify(b, (_, x) => (typeof x === 'bigint' ? String(x) : x));
	if (!same(origins(d), origins(was))) v.origins = { items: origins(d) };
	if (!same(retention(d), retention(was))) v.retention = retention(d);
	if (!same(features(d), features(was))) v.features = { ...from.features, ...features(d) }; // Replaced whole: one this form does not know stays.
	if (!same(limits(d), limits(was))) v.limits = limits(d);
	if (!same(moderation(d), moderation(was))) v.moderation = moderation(d);
	if (!same(content(d), content(was))) v.content = content(d);
	if (!same(memberRooms(d), memberRooms(was))) v.memberRooms = memberRooms(d);
	if (!same(direct(d), direct(was))) v.direct = direct(d);
	if (d.files && !same(files(d), files(was))) v.files = files(d);
	if (d.notifications && !same(notifications(d), notifications(was))) v.notifications = notifications(d);
	if (!Object.keys(v).length) return undefined;
	return { ...v, ref: { key: { case: 'id', value: from.id } }, dateUpdated: from.dateUpdated };
}
