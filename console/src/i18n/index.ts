// The languages of the console. `t` is the catalogue of the one in use: read it
// while rendering (`t.boards.title`) and not into a constant of a module, which
// would keep the language that the page began with.

import { useSyncExternalStore } from 'react';
import { en } from './en.tsx';
import { ko } from './ko.tsx';

export type Messages = typeof en;
export type Language = 'en' | 'ko';

export const catalogues: Record<Language, Messages> = { en, ko };
/** What each calls itself, which is not translated. */
export const languages: { value: Language; label: string }[] = [
	{ value: 'en', label: 'English' },
	{ value: 'ko', label: '한국어' },
];

const key = 'flux.console.language';
const listeners = new Set<() => void>();
const known = (v: unknown): v is Language => v === 'en' || v === 'ko';

/** The first language of the browser that there is a catalogue for. */
export function preferred(of: readonly string[]): Language {
	return of.map((v) => v.toLowerCase().split('-')[0]).find(known) ?? 'en';
}

function chosen(): Language | undefined {
	try {
		const v = localStorage.getItem(key);
		return known(v) ? v : undefined;
	} catch {
		return undefined;
	}
}

export let language: Language = 'en';
export let t: Messages = en;
/** For `Intl`: the browser's own variety of the language, such as en-GB, if it names one. */
export let locale = 'en-US';

function use(v: Language) {
	language = v;
	t = catalogues[v];
	locale = navigator.languages.find((l) => l.toLowerCase().startsWith(`${v}-`)) ?? (v === 'ko' ? 'ko-KR' : 'en-US');
	document.documentElement.lang = v;
	document.title = t.title;
}

/** What was chosen here before, or else the browser's. */
export function startLanguage() {
	use(chosen() ?? preferred(navigator.languages));
	for (const fn of listeners) fn();
}

export function chooseLanguage(v: Language) {
	try {
		localStorage.setItem(key, v);
	} catch {
		// It lasts until the page is closed.
	}
	use(v);
	for (const fn of listeners) fn();
}

/** Renders again when the language changes, and all that is below with it. */
export function useLanguage(): Language {
	return useSyncExternalStore(
		(fn) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		() => language,
	);
}

startLanguage();
