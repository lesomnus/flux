import type { Activity, Flux, Store } from '@lesomnus/flux';

/** The part of React Native's `AppState` that is used. */
export interface AppStateLike {
	readonly currentState: string | null | undefined;
	addEventListener(type: 'change', listener: (state: any) => void): { remove(): void };
}

/** The part of `@react-native-community/netinfo` that is used. */
export interface NetInfoLike {
	/** It calls the listener with how things are at once, and after each change. */
	addEventListener(listener: (state: { type?: string; isConnected: boolean | null }) => void): () => void;
}

/**
 * Tells the client when the app is in the background or offline. It listens for as
 * long as somebody listens to it, which the client does until it is closed.
 *
 * The system stops an app some seconds after it left the screen, timers included, so
 * a socket that was open may be long dead when the app is back and look fine. That is
 * why an absence longer than `grace` counts as one also when it is only noticed at
 * its end.
 */
export function appActivity(app: AppStateLike, net: NetInfoLike | undefined, grace: number): Store<Activity> {
	let now: Activity = { visible: app.currentState !== 'background', online: true };
	const listeners = new Set<() => void>();
	const set = (change: Partial<Activity>) => {
		const next = { ...now, ...change };
		if (next.visible === now.visible && next.online === now.online) return;
		now = next;
		for (const fn of [...listeners]) fn();
	};

	let leftAt: number | null = null;
	let leaving: ReturnType<typeof setTimeout> | undefined;
	const onApp = (state: string) => {
		// iOS says `inactive` under a call or the app switcher; the app is still seen.
		if (state === 'background') {
			if (leftAt !== null || !now.visible) return;
			leftAt = Date.now();
			leaving = setTimeout(() => set({ visible: false }), grace);
		} else if (state === 'active') {
			clearTimeout(leaving);
			if (leftAt !== null && Date.now() - leftAt >= grace) set({ visible: false });
			leftAt = null;
			set({ visible: true });
		}
	};

	let type: string | undefined;
	const onNet = (state: { type?: string; isConnected: boolean | null }) => {
		// Null is "not known yet".
		const online = state.isConnected !== false;
		// From Wi-Fi to mobile data there may be no moment offline, and no socket lives through it.
		if (online && type !== undefined && state.type !== undefined && state.type !== type) set({ online: false });
		if (online && state.type !== 'unknown') type = state.type;
		set({ online });
	};

	let stop: (() => void) | undefined;
	const start = () => {
		const sub = app.addEventListener('change', onApp);
		const deaf = net?.addEventListener(onNet);
		stop = () => {
			sub.remove();
			deaf?.();
			clearTimeout(leaving);
			leftAt = null;
		};
	};

	return {
		getSnapshot: () => now,
		subscribe: (listener) => {
			const entry = () => listener();
			listeners.add(entry);
			if (listeners.size === 1) start();
			return () => {
				if (listeners.delete(entry) && listeners.size === 0) stop?.();
			};
		},
	};
}

const always: Store<Activity> = {
	getSnapshot: ((now: Activity) => () => now)({ visible: true, online: true }),
	subscribe: () => () => {},
};
const activities = new WeakMap<Flux, Store<Activity>>();

export const setActivity = (flux: Flux, activity: Store<Activity>): void => void activities.set(flux, activity);
/** One made with `createFlux` itself is always taken to be in front. */
export const activityOf = (flux: Flux): Store<Activity> => activities.get(flux) ?? always;
