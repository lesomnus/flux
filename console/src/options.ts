// The choices that more than one page gives, in the language in use.

import { Anonymity, BodyFormat, DirectFrom, DirectStaff, ModerationMode, NotifyLevel, Pinners, Pollers, PresenceList, Preset, PreviewImages, Reporters, RoomAccess, RoomMakers, Who } from '../gen/app/board_pb.js';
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

/** Who may pin, of those who may write. */
export const pinners = (): Option<Pinners>[] => [
	{ value: Pinners.WRITERS, label: t.form.pinWriters, hint: t.who.writersHint },
	{ value: Pinners.MODERATORS, label: t.form.pinModerators },
];

/** Whether a room tells who is in it. */
export const presenceLists = (): Option<PresenceList>[] => [
	{ value: PresenceList.OFF, label: t.form.listOff, hint: t.form.listOffHint },
	{ value: PresenceList.OPTIONAL, label: t.form.listOptional, hint: t.form.listOptionalHint },
	{ value: PresenceList.REQUIRED, label: t.form.listRequired, hint: t.form.listRequiredHint },
];

export const modes = (): Option<ModerationMode>[] => [
	{ value: ModerationMode.NONE, label: t.modes.none, hint: t.modes.noneHint },
	{ value: ModerationMode.HOLD_LINKS, label: t.modes.hold_links, hint: t.modes.linksHint },
	{ value: ModerationMode.HOLD_ANONYMOUS, label: t.modes.hold_anonymous, hint: t.modes.anonymousHint },
	{ value: ModerationMode.HOLD_ALL, label: t.modes.hold_all, hint: t.modes.allHint },
];

export const reporters = (): Option<Reporters>[] => [
	{ value: Reporters.ANYONE, label: t.who.anyone },
	{ value: Reporters.USERS, label: t.who.users, hint: t.form.reportUsersHint },
	{ value: Reporters.OFF, label: t.form.reportOff },
];

/** Who may upload, of those who may write. */
export const uploaders = (): Option<Who>[] => [
	{ value: Who.USERS, label: t.who.users, hint: t.form.uploadUsersHint },
	{ value: Who.WRITERS, label: t.who.writers },
	{ value: Who.ANYONE, label: t.who.anyone, hint: t.form.uploadAnyoneHint },
];

export const formats = (): Option<BodyFormat>[] => [
	{ value: BodyFormat.MARKDOWN, label: t.form.formatMarkdownDefault, hint: t.form.formatMarkdownHint },
	{ value: BodyFormat.PLAIN, label: t.form.formatPlain },
];

export const pictures = (): Option<PreviewImages>[] => [
	{ value: PreviewImages.LINK, label: t.form.picturesLink, hint: t.form.picturesLinkHint },
	{ value: PreviewImages.PROXY, label: t.form.picturesProxy, hint: t.form.picturesProxyHint },
	{ value: PreviewImages.NONE, label: t.form.picturesNone },
];

export const pollers = (): Option<Pollers>[] => [
	{ value: Pollers.OFF, label: t.form.pollsOff },
	{ value: Pollers.WRITERS, label: t.who.writers },
	{ value: Pollers.USERS, label: t.who.users },
	{ value: Pollers.ANYONE, label: t.who.anyone },
];

export const accesses = (): Option<RoomAccess>[] => [
	{ value: RoomAccess.OPEN, label: t.members.open, hint: t.members.openHint },
	{ value: RoomAccess.MEMBERS, label: t.members.only, hint: t.members.onlyHint },
];

export const makers = (): Option<RoomMakers>[] => [
	{ value: RoomMakers.OFF, label: t.form.pollsOff, hint: t.form.makersOffHint },
	{ value: RoomMakers.WRITERS, label: t.who.writers },
	{ value: RoomMakers.USERS, label: t.who.users },
	{ value: RoomMakers.ANYONE, label: t.who.anyone },
];

export const beginners = (): Option<DirectFrom>[] => [
	{ value: DirectFrom.OFF, label: t.form.directOff },
	{ value: DirectFrom.STAFF, label: t.form.directByStaff, hint: t.form.directByStaffHint },
	{ value: DirectFrom.SHARED, label: t.form.directShared, hint: t.form.directSharedHint },
	{ value: DirectFrom.USERS, label: t.who.users, hint: t.form.directUsersHint },
];

export const staffReads = (): Option<DirectStaff>[] => [
	{ value: DirectStaff.REPORTED, label: t.form.staffReported, hint: t.form.staffReportedHint },
	{ value: DirectStaff.ALL, label: t.form.staffAll, hint: t.form.staffAllHint },
];

/** What participants are told of who did not choose. */
export const levels = (): Option<NotifyLevel>[] => [
	{ value: NotifyLevel.ALL, label: t.form.levelAll, hint: t.form.levelAllHint },
	{ value: NotifyLevel.MENTIONS, label: t.form.levelMentions },
	{ value: NotifyLevel.OFF, label: t.form.levelOff, hint: t.form.levelOffHint },
];

export const labelOf = <T,>(options: Option<T>[], v: T) => options.find((o) => o.value === v)?.label ?? t.common.unknown;

/** `120/m:20`, `off` or nothing, in words. */
export function rateText(rate = ''): string {
	const [, n, unit, burst] = /^(\d+)\/([smh])(?::(\d+))?$/.exec(rate) ?? [];
	if (n && unit) return t.boards.rate(compact(Number(n)), t.boards.rateUnits[unit] ?? unit, burst ? compact(Number(burst)) : '');
	return rate === 'off' ? t.boards.rateOff : rate || t.boards.rateDefault;
}
