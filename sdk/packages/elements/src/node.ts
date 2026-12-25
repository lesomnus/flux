// Descriptions of nodes, and small ones that several files draw. What is loaded later has a
// copy of this in a file of its own, next to the one in a single script: nothing in here may
// have a state, or be compared by what class it is.
import type { Member } from '@lesomnus/flux';
import type { FluxElement } from './base.ts';

export interface Props {
	key?: string;
	/** Called once with the new element. */
	ref?: (el: any) => void;
	style?: Record<string, string>;
	/** What the page gave to be in it, in place of children. */
	node?: Node;
	[name: string]: unknown;
}

export interface VNode {
	tag: string;
	props: Props;
	children: Child[];
}

export type Child = VNode | string | number | null | undefined | false | Child[];

export function h(tag: string, props?: Props | null, ...children: Child[]): VNode {
	return { tag, props: props ?? {}, children };
}

/** The children as one list of elements and texts, without what draws nothing. */
export const flatten = (children: Child[]): (VNode | string)[] => flat(children, []);

function flat(children: Child[], out: (VNode | string)[]): (VNode | string)[] {
	for (const c of children) {
		if (Array.isArray(c)) flat(c, out);
		else if (typeof c === 'object' && c !== null) out.push(c);
		else if (c !== null && c !== undefined && c !== false && c !== '') out.push(String(c));
	}
	return out;
}

/** What a framework sets for an attribute without a value: `true`, or the empty text that it has in HTML. */
export const isOn = (v: unknown): boolean => v === '' || Boolean(v);

export function icon(path: string): VNode {
	const look = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
	return h('svg', { ...look, 'aria-hidden': 'true' }, h('path', { d: path }));
}


/** What a browser shows of what the server serves; the rest is a download. */
export const picture = /^image\/(png|jpeg|gif|webp|avif)$/;


/** The first letter of a name, in a colour that goes with the id. */
export function letter(id: string, name: string, erased = false): VNode {
	let hue = 0;
	for (const c of id) hue = (hue * 31 + c.charCodeAt(0)) % 360;
	const text = erased ? '–' : ([...name][0] ?? '?').toUpperCase();
	return h('span', { class: 'avatar', part: 'avatar', 'aria-hidden': 'true', style: { '--hue': String(hue) } }, text);
}

/** The people of a conversation without the visitor: their names, and the picture of the first. */
export function asPeople(el: FluxElement, people: readonly Member[], me: string | undefined): [string, VNode] {
	const others = people.filter((p) => p.id !== me);
	// Whoever is gone left it, or was erased.
	if (others.length === 0) return [el.t('erased'), letter('', '', true)];
	const names = others.map((p) => p.name || el.t('someone'));
	return [names.join(', '), el.picture(others[0]!, names[0]!)];
}
