import type { Activity, ConnectionSnapshot, MentionList, RoomList } from '@lesomnus/flux';
import { useFlux } from '@lesomnus/flux-react';
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { activityOf } from './activity.ts';

/** What {@link useFluxAppState} gives. */
export interface FluxAppState extends Activity {
	/** How the socket is: `flux.connection`. */
	connection: ConnectionSnapshot;
}

/**
 * Whether the app is in front and online as the client sees it, and how its socket is:
 * for a line that says "You are offline". It changes nothing; the client looks after
 * itself.
 */
export function useFluxAppState(): FluxAppState {
	const flux = useFlux();
	const activity = activityOf(flux);
	const now = useSyncExternalStore(activity.subscribe, activity.getSnapshot);
	const connection = useSyncExternalStore(flux.connection.subscribe, flux.connection.getSnapshot);
	return { ...now, connection };
}

/** What {@link useUnreadBadge} takes. */
export interface UnreadBadgeOptions {
	/**
	 * What to count. `rooms`, the default: rooms with something new. `mentions`: messages
	 * that mention the visitor and are not read. `events`: all that is new, reactions and
	 * edits included, so it may be more than the messages.
	 */
	of?: 'rooms' | 'mentions' | 'events';
	/** How often to ask while the app is in front, in ms. 30000 by default. */
	poll?: number;
	/** Keep the socket open, so that mentions count at once. Off by default. */
	live?: boolean;
}

/**
 * A number for the badge of the app's icon, such as for `setBadgeCountAsync`; null until it
 * is known. It looks at the latest 200 rooms or mentions. While the app is in the background
 * it stands still: there the push message has to bring the number.
 */
export function useUnreadBadge({ of = 'rooms', poll = 30_000, live = false }: UnreadBadgeOptions = {}): number | null {
	const flux = useFlux();
	const list = useMemo<RoomList | MentionList>(
		() => (of === 'mentions' ? flux.mentionList({ limit: 200, poll }) : flux.unreadList({ limit: 200, poll })),
		[flux, of, poll],
	);
	useEffect(() => void list.load(), [list]);
	useEffect(() => (live ? flux.connect() : undefined), [flux, live]);
	const s = useSyncExternalStore<ReturnType<typeof list.getSnapshot>>(list.subscribe, list.getSnapshot);
	if (s.status !== 'ready') return null;
	if ('mentions' in s) return s.mentions.filter((m) => !m.read).length;
	const fresh = s.rooms.filter((r) => (r.unread ?? 0) > 0);
	return of === 'rooms' ? fresh.length : fresh.reduce((n, r) => n + (r.unread ?? 0), 0);
}
