// What a count says: in a file of its own, since the small script has no other texts.

/** The part of strings.ts that a count needs. */
export const counted = {
	en: { comments: '{n} comments', commentsOne: '1 comment' },
	ko: { comments: '댓글 {n}개', commentsOne: '댓글 1개' },
};

export function fill(text: string, values: Record<string, string | number> = {}): string {
	return text.replace(/\{(\w+)\}/g, (all, k: string) => (k in values ? String(values[k]) : all));
}

/** The language of an element: its own, that around it, or the visitor's. */
export const languageOf = (el: Element): string => el.closest('[lang]')?.getAttribute('lang') || navigator.language || 'en';

export const isKorean = (lang: string): boolean => /^ko\b/i.test(lang);

/** What is no language makes `Intl` throw. */
export function localeOf(lang: string): string | undefined {
	try {
		return Intl.getCanonicalLocales(lang)[0];
	} catch {
		return undefined;
	}
}

/** "3 comments", as `<flux-count>` says it, or the number alone. */
export function countText(n: number, lang: string, plain: boolean, strings: { comments?: string; commentsOne?: string } = {}): string {
	const base = isKorean(lang) ? counted.ko : counted.en;
	const number = n.toLocaleString(localeOf(lang));
	if (plain) return number;
	return n === 1 ? fill(strings.commentsOne ?? base.commentsOne) : fill(strings.comments ?? base.comments, { n: number });
}
