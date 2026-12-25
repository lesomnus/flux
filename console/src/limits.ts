// What the pages say of settings and of how far off a limit may be. The wording
// follows docs/limits.md and docs/protocol.md; when a row there changes, so does
// this.

import { Anonymity, Preset, Who } from '../gen/app/board_pb.js';
import type { Option } from './ui/index.tsx';

export const presets: Option<Preset>[] = [
	{ value: Preset.COMMENTS, label: 'Comments', hint: 'Read and written over plain requests, newest or best first. Typing and presence are off unless you turn them on.' },
	{ value: Preset.CHAT, label: 'Chat', hint: 'Followed live over a socket. Typing and presence are on unless you turn them off.' },
];

export const anonymities: Option<Anonymity>[] = [
	{ value: Anonymity.BOARD, label: 'One identity for each board', hint: 'A visitor is the same person when they come back to this board, and a stranger on your others.' },
	{ value: Anonymity.TENANT, label: 'One identity on all your boards', hint: 'A visitor is the same person on every board that has this setting.' },
	{ value: Anonymity.SESSION, label: 'Somebody new each session', hint: 'Nobody is recognised, not even an hour later: they cannot edit what they wrote before, and a ban lasts as long as the session.' },
	{ value: Anonymity.OFF, label: 'Only signed-in users take part', hint: 'Visitors without a user token from your site may read and nothing else.' },
];

export const whos: Option<Who>[] = [
	{ value: Who.ANYONE, label: 'Anyone', hint: 'Anonymous visitors too, where the setting above gives them an identity.' },
	{ value: Who.USERS, label: 'Signed-in users', hint: 'Visitors your site vouches for with a user token.' },
	{ value: Who.WRITERS, label: 'Writers only', hint: 'Users with the role writer or moderator, from their user token or granted here.' },
];

export const whoText = { anyone: 'anyone', users: 'signed-in users', writers: 'writers only' } as const;

export const text = {
	directory: 'A change reaches the message server a moment later, when its copy of the settings is read again.',
	publicRead: 'Anybody can read without a session, and pages can be cached. A removed message may be served from a cache for about 2 seconds more.',
	origins: 'The web sites whose pages may use the board, one on each line, like https://www.example.com. Empty means any. At most 100. This stops other sites from embedding the board; a program that is not a browser can send any origin it likes.',
	retention:
		'Old messages are removed by a periodic sweep, not the moment they pass a limit. A room can hold more than this for a while: usually under a minute, and longer in a deployment with very many rooms. What is removed cannot be brought back.',
	maxAge: 'Events older than this go, a little later than on the dot and never earlier.',
	maxEvents: 'Counts events of every type in a room: reactions, edits and removals as well as messages. So fewer messages than this may be left.',
	maxBytes: 'Counts the text and content as they were sent. What the database uses is several times as much, and a room of reactions alone counts as nothing.',
	typing: 'Shows who is typing. A hint: signals are not stored and may be lost.',
	presence: 'How many are in a room right now. An estimate: it counts open connections and not people, and runs some 10 seconds behind.',
	roomPolicy: 'Other servers notice a change within about 10 seconds when they do not hear of it at once.',
	announcement: 'Only writers write, and anyone may react. Give somebody the role writer under Roles, or in the user token your site signs.',
	closed: 'A closed room can be read and takes nothing new. Messages can still be removed.',
	deleteRoom: 'The room goes with its messages, its settings and everybody’s read position. Bans and roles that name it stay. If somebody writes to it again, it starts over, empty.',
	ban: 'A ban refuses what they send, refuses new sessions and closes their open connections.',
	mute: 'A mute refuses what they send. They stay connected and can read.',
	banLimit: 'Neither stops reading: that goes on until their session ends, and without one on a board with public reading. Within a few seconds, or 30 at most, every server knows.',
	banAnon: 'An anonymous visitor who clears their browser’s storage is somebody new, and no longer banned.',
	grant: 'A role adds to those in the participant’s user token, and works in sessions that are open already.',
	redact: 'The text is erased for everybody, for good. The message stays in its place as removed, and a cache may serve it for about 2 seconds more.',
	usage: 'About 10 seconds behind. The bytes are of what was sent, removed messages included; the database takes several times as much.',
	usageActive: 'An active participant is one who wrote that day, if only a reaction. A visitor who makes a new identity counts again.',
	events: 'Counted from positions in the log, so a little too high where retention has removed reactions or edits.',
	rate: 'A participant may send 120 events a minute to a board and a room takes 6000, each counted by every server on its own, so with several servers it can be that many times more.',
	log: 'Kept for good. It holds what staff did at the message server; changes of boards and keys are in the trail of the control plane.',
	stats: 'Of the one server that answered. Behind a load balancer, asking again may show another.',
	pass: 'Whoever loses a role keeps what it allowed at the message server for up to 5 minutes.',
	hs256: 'The secret is kept as it is in the database of flux. A public key cannot be used to sign, so prefer one when your backend can.',
	rotate: 'Every anonymous visitor of the tenant becomes somebody else, on all of its boards, at their next session. They cannot edit or remove what they wrote before, and bans and roles of anonymous visitors no longer reach the people they were meant for. Signed-in users are not affected. There is no way back and no overlap.',
	close: 'Its boards and keys are gone for the message server within moments: nobody can read or write there. Nothing is erased, its staff can still sign in here, and reopening brings everything back.',
} as const;
