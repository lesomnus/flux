import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ago, compact, count, duration, size } from '../src/format.ts';
import { catalogues, chooseLanguage, preferred, startLanguage, t } from '../src/i18n/index.ts';
import { rateText } from '../src/options.ts';
import { Start } from '../src/start.tsx';
import { fakes } from './fakes.ts';

/** Every message by its path, those that take arguments as they come out with some. */
function messages(of: object, path = ''): Map<string, string> {
	const all = new Map<string, string>();
	for (const [k, v] of Object.entries(of)) {
		const at = path ? `${path}.${k}` : k;
		if (v && typeof v === 'object') for (const [p, m] of messages(v, at)) all.set(p, m);
		else {
			const said = typeof v === 'function' ? v(...(at.endsWith('keepsAbout') ? [['x']] : ['x', 'x', 'x'])) : v;
			all.set(at, isValidElement(said) ? renderToStaticMarkup(said) : String(said));
		}
	}
	return all;
}

const en = messages(catalogues.en);
const ko = messages(catalogues.ko);

// Names that are the same in both: identifiers, and products.
const same = [/^common\.unknown$/, /^errors\.said$/, /^moderate\.(writer|moderator)$/, /^boards\.id$/, /^people\.wroteIn$/, /^operator\.inUse$/, /^errors\.noId$/];
const latin = (at: string) => same.some((r) => r.test(at));

describe('the catalogues', () => {
	it('have the same messages, none of them missing from either', () => {
		expect([...ko.keys()].filter((k) => !en.has(k))).toEqual([]);
		expect([...en.keys()].filter((k) => !ko.has(k))).toEqual([]);
	});
	it('leave none empty', () => {
		for (const all of [en, ko]) expect([...all].filter(([, v]) => !v.trim() || v.includes('undefined')).map(([k]) => k)).toEqual([]);
	});
	it('are in their own language', () => {
		expect([...en].filter(([, v]) => /[ㄱ-ㆎ가-힣]/.test(v) && !/바보|바\*보/.test(v)).map(([k]) => k)).toEqual([]);
		expect([...ko].filter(([k, v]) => !/[가-힣]/.test(v) && !latin(k)).map(([k]) => k)).toEqual([]);
	});
});

describe('the language', () => {
	afterEach(() => {
		localStorage.clear();
		act(() => chooseLanguage('en'));
	});

	it('is the first of the browser’s that there is', () => {
		expect(preferred(['ko-KR', 'en-US'])).toBe('ko');
		expect(preferred(['fr-FR', 'ko', 'en'])).toBe('ko');
		expect(preferred(['en-GB', 'ko'])).toBe('en');
		expect(preferred(['fr'])).toBe('en');
		expect(preferred([])).toBe('en');
	});
	it('is remembered once chosen, over the browser’s', () => {
		vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['ko-KR']);
		localStorage.clear();
		startLanguage();
		expect(t).toBe(catalogues.ko);
		chooseLanguage('en');
		startLanguage();
		expect(t).toBe(catalogues.en);
	});
	it('is of numbers and times too', () => {
		chooseLanguage('ko');
		expect([count(12_900), compact(12_900), size(1536), duration(5400), duration(2_592_000)]).toEqual(['12,900', '1.3만', '1.5 KiB', '1.5시간', '30일']);
		const now = new Date('2026-12-25T00:00:00Z');
		expect(ago(new Date('2026-12-24T22:00:00Z'), now)).toBe('2시간 전');
		// Between the moment that is now and a whole minute.
		expect(ago(new Date('2026-12-24T23:59:10Z'), now)).toBe('1분 전');
		expect(rateText('120/m:20')).toBe('분당 120개, 한꺼번에 20개');
	});
	it('changes under a form without emptying it', async () => {
		const f = fakes('admin');
		vi.stubGlobal('fetch', f.fetch);
		window.history.replaceState(null, '', '/boards/new');
		const user = userEvent.setup();
		render(<Start transport={f.transport} />);
		await user.type(await screen.findByLabelText('Alias'), 'lounge');
		await user.selectOptions(screen.getByLabelText('Language'), '한국어');
		expect((screen.getByLabelText('별칭') as HTMLInputElement).value).toBe('lounge');
		expect(document.documentElement.lang).toBe('ko');
		expect(within(screen.getByRole('navigation')).getByRole('link', { name: '변경 이력' })).toBeTruthy();
		await user.click(screen.getByRole('button', { name: '보드 만들기' }));
		await screen.findByRole('heading', { name: /lounge/ });
	});
});
