let fill = (bytes: Uint8Array<ArrayBuffer>): unknown => crypto.getRandomValues(bytes);

/**
 * Has ids and seeds made with another source of random bytes than
 * `crypto.getRandomValues`, for where there is no such global, as in React Native.
 * It must be a cryptographic one: whoever guesses a seed is that visitor. It is for
 * all clients of the page.
 */
export function setRandomSource(source: (bytes: Uint8Array<ArrayBuffer>) => unknown): void {
	fill = source;
}

/** @internal */
export function randomBytes(n: number): Uint8Array {
	const b = new Uint8Array(n);
	fill(b);
	return b;
}

let lastMs = 0;
let counter = 0;

/**
 * Makes a UUIDv7. Ids made by one page sort in the order they were made, also
 * within a millisecond (RFC 9562 section 6.2, method 1).
 */
export function uuidv7(): string {
	const b = randomBytes(16);

	const now = Date.now();
	if (now > lastMs) {
		lastMs = now;
		counter = ((b[6]! << 8) | b[7]!) & 0x7ff;
	} else if (++counter > 0xfff) {
		// The counter ran out, or the clock went back: borrow from the future.
		lastMs++;
		counter = 0;
	}

	let ms = lastMs;
	for (let i = 5; i >= 0; i--) {
		b[i] = ms % 256;
		ms = Math.floor(ms / 256);
	}
	b[6] = 0x70 | (counter >> 8);
	b[7] = counter & 0xff;
	b[8] = 0x80 | (b[8]! & 0x3f);

	const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
