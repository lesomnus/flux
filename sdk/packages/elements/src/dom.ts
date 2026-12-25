// A small renderer: descriptions of nodes, and a patch that makes a parent's
// children match them. Nodes keep their identity by tag and key, so focus, scroll
// position and what is being typed stay.

type Handler = (e: any) => unknown;

export interface Props {
	key?: string;
	/** Called once with the new element. */
	ref?: (el: any) => void;
	style?: Record<string, string>;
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

const SVG = 'http://www.w3.org/2000/svg';
const svg = new Set(['svg', 'path']);
const drawn = new WeakMap<Node, VNode>();
/** What a server drew and nobody drew here yet: it has no handlers, and its properties are not known. */
const adopted = new WeakSet<Node>();
/** What is set as a property, since the attribute says only how it began. */
const live = new Set(['value', 'checked', 'disabled', 'open']);

/** Makes the children of `parent` what is described. A description that is the same object is left as it is. */
export function patch(parent: Node, children: Child[]): void {
	const old = new Map(named([...parent.childNodes], (n) => [n.nodeName.toLowerCase(), drawn.get(n)?.props.key]));

	const next: Node[] = [];
	const now = named(flat(children, []), (c) => (typeof c === 'string' ? ['#text', undefined] : [c.tag, c.props.key]));
	for (const [k, c] of now) {
		let node = old.get(k);
		old.delete(k);
		if (typeof c === 'string') {
			node ??= document.createTextNode(c);
			if (node.nodeValue !== c) node.nodeValue = c;
		} else {
			const was = node && drawn.get(node);
			const el = (node ??= svg.has(c.tag) ? document.createElementNS(SVG, c.tag) : document.createElement(c.tag)) as HTMLElement;
			if (was !== c) {
				drawn.set(el, c);
				// A <select> takes its value once its options are there.
				patch(el, c.children);
				dress(el, was?.props ?? {}, c.props);
				if (!was || adopted.delete(el)) c.props.ref?.(el);
			}
		}
		next.push(node);
	}
	for (const n of old.values()) parent.removeChild(n);
	next.forEach((n, i) => {
		const at = parent.childNodes[i] ?? null;
		if (at !== n) parent.insertBefore(n, at);
	});
}

/**
 * Takes what a server drew of the same description for its own, so that the `patch` after
 * it changes only what is different. What does not match is left for `patch` to replace.
 */
export function adopt(parent: Node, children: Child[]): void {
	const there = [...parent.childNodes].filter((n) => n instanceof Element);
	const elements = flat(children, []).filter((c) => typeof c !== 'string');
	elements.forEach((c, i) => {
		const el = there[i];
		if (el?.localName !== c.tag || drawn.has(el)) return;
		drawn.set(el, h(c.tag, c.props.key === undefined ? null : { key: c.props.key }));
		adopted.add(el);
		adopt(el, c.children);
	});
}

/** The children as one list of elements and texts, without what draws nothing. */
export const flatten = (children: Child[]): (VNode | string)[] => flat(children, []);

/** Gives each a name that is its own among its siblings. */
function named<T>(items: readonly T[], of: (x: T) => [string, string | undefined]): [string, T][] {
	const seen = new Map<string, number>();
	return items.map((x) => {
		const [tag, key] = of(x);
		if (key !== undefined) return [`${tag} ${key}`, x];
		const n = seen.get(tag) ?? 0;
		seen.set(tag, n + 1);
		return [`${tag}#${n}`, x];
	});
}

function flat(children: Child[], out: (VNode | string)[]): (VNode | string)[] {
	for (const c of children) {
		if (Array.isArray(c)) flat(c, out);
		else if (typeof c === 'object' && c !== null) out.push(c);
		else if (c !== null && c !== undefined && c !== false && c !== '') out.push(String(c));
	}
	return out;
}

function dress(el: HTMLElement, was: Props, now: Props): void {
	for (const k of new Set([...Object.keys(was), ...Object.keys(now)])) {
		if (k === 'key' || k === 'ref') continue;
		const v = now[k];
		if (live.has(k)) {
			// Compared with what is there, which the visitor may have changed.
			if ((el as any)[k] !== (v ?? '')) (el as any)[k] = v ?? '';
		} else if (v === was[k]) {
			continue;
		} else if (k.startsWith('on')) {
			(el as any)[k] = (v as Handler | undefined) ?? null;
		} else if (k === 'style') {
			for (const [p, x] of Object.entries((v as Props['style']) ?? {})) el.style.setProperty(p, x);
		} else if (v === null || v === undefined || v === false) {
			el.removeAttribute(k);
		} else {
			el.setAttribute(k, v === true ? '' : String(v));
		}
	}
}
