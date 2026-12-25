/** What came of an export. */
export interface Exported {
	file: Blob;
	/** Whether it has its last line. Without, something broke off and it is not whole. */
	whole: boolean;
}

/** Reads an export to its end, or to where it broke off. */
export async function keep(bytes: AsyncIterable<Uint8Array<ArrayBuffer>>, onSize: (bytes: number) => void, signal?: AbortSignal): Promise<Exported> {
	let file = new Blob([], { type: 'application/x-ndjson' });
	let parts: Uint8Array<ArrayBuffer>[] = [];
	let waiting = 0;
	// Into the blob now and then: a browser may keep that on the disk, and the parts it may not.
	const put = () => {
		file = new Blob([file, ...parts], { type: file.type });
		parts = [];
		waiting = 0;
	};
	try {
		for await (const part of bytes) {
			parts.push(part);
			waiting += part.length;
			onSize(file.size + waiting);
			if (waiting > 8 << 20) put();
		}
	} catch (e) {
		// What came is kept, and has no last line.
		if (signal?.aborted || file.size + waiting === 0) throw e;
	}
	put();
	return { file, whole: isWhole(await file.slice(-1024).text()) };
}

/** Whether the end of an export is its last line. */
export function isWhole(tail: string): boolean {
	try {
		return JSON.parse(tail.trimEnd().split('\n').at(-1) ?? '').kind === 'end';
	} catch {
		return false;
	}
}
