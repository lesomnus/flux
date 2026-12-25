import { files, type Part, type Parts } from './parts.ts';

const there: Partial<Parts> = {};
const coming = new Map<Part, Promise<unknown>>();
const failed = new Set<Part>();

export const part = <K extends Part>(name: K): Parts[K] | undefined => there[name];

/** Whether it could not be loaded. It is not asked for again by drawing, only by `load`. */
export const isMissing = (name: Part): boolean => failed.has(name);

export function load<K extends Part>(name: K): Promise<Parts[K]> {
	if (there[name]) return Promise.resolve(there[name]);
	let p = coming.get(name) as Promise<Parts[K]> | undefined;
	if (p) return p;
	failed.delete(name);
	p = files[name]() as Promise<Parts[K]>;
	coming.set(name, p);
	p.then(
		(m) => {
			there[name] = m;
		},
		(error: unknown) => {
			coming.delete(name);
			failed.add(name);
			console.error(`flux: the file "${name}" of the elements could not be loaded. All of them go next to each other.`, error);
		},
	);
	return p;
}

/** What is there from the start: all of it in one file, or on a server, which draws at once. */
export function have(parts: Partial<Parts>): void {
	Object.assign(there, parts);
}
