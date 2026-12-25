// The choices that more than one page gives, in the language in use.

import { Anonymity, Preset, Who } from '../gen/app/board_pb.js';
import { compact } from './format.ts';
import { t } from './i18n/index.ts';
import type { Option } from './ui/index.tsx';

export const presets = (): Option<Preset>[] => [
	{ value: Preset.COMMENTS, label: t.presets.comments, hint: t.presets.commentsHint },
	{ value: Preset.CHAT, label: t.presets.chat, hint: t.presets.chatHint },
];

export const anonymities = (): Option<Anonymity>[] => [
	{ value: Anonymity.BOARD, label: t.anonymity.board, hint: t.anonymity.boardHint },
	{ value: Anonymity.TENANT, label: t.anonymity.tenant, hint: t.anonymity.tenantHint },
	{ value: Anonymity.SESSION, label: t.anonymity.session, hint: t.anonymity.sessionHint },
	{ value: Anonymity.OFF, label: t.anonymity.off, hint: t.anonymity.offHint },
];

export const whos = (): Option<Who>[] => [
	{ value: Who.ANYONE, label: t.who.anyone, hint: t.who.anyoneHint },
	{ value: Who.USERS, label: t.who.users, hint: t.who.usersHint },
	{ value: Who.WRITERS, label: t.who.writers, hint: t.who.writersHint },
];

export const labelOf = <T,>(options: Option<T>[], v: T) => options.find((o) => o.value === v)?.label ?? t.common.unknown;

/** `120/m:20`, `off` or nothing, in words. */
export function rateText(rate = ''): string {
	const [, n, unit, burst] = /^(\d+)\/([smh])(?::(\d+))?$/.exec(rate) ?? [];
	if (n && unit) return t.boards.rate(compact(Number(n)), t.boards.rateUnits[unit] ?? unit, burst ? compact(Number(burst)) : '');
	return rate === 'off' ? t.boards.rateOff : rate || t.boards.rateDefault;
}
