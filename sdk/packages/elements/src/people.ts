import type { Member } from '@lesomnus/flux';
import type { FluxElement } from './base.ts';
import { h, type VNode } from './dom.ts';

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
	return [names.join(', '), letter(others[0]!.id, names[0]!)];
}
