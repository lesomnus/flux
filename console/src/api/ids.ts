// An id is 16 bytes to the control plane and a UUID string to everybody else.

export function uuid(id: Uint8Array): string {
	const hex = Array.from(id, (b) => b.toString(16).padStart(2, '0')).join('');
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The bytes of a UUID, or undefined for what is none. */
export function bytes(id: string): Uint8Array<ArrayBuffer> | undefined {
	const hex = id.toLowerCase().replaceAll('-', '');
	if (!/^[0-9a-f]{32}$/.test(hex)) return undefined;
	return Uint8Array.from({ length: 16 }, (_, i) => Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16));
}
