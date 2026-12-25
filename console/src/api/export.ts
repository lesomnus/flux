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

/** Hands a file to the browser, as a download would. */
export function save(file: Blob, name: string) {
	const a = document.createElement('a');
	a.href = URL.createObjectURL(file);
	a.download = name;
	a.click();
	setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

/**
 * Rows as a file for a spreadsheet, whose first bytes tell Excel that it is UTF-8. What a
 * visitor called themselves or a room could be a formula there, so such text is quoted.
 */
export function csv(rows: readonly (readonly (string | number)[])[]): Blob {
	const cell = (v: string | number) => {
		if (typeof v === 'number') return String(v);
		const text = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
		return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
	};
	return new Blob(['\ufeff', ...rows.map((r) => `${r.map(cell).join(',')}\r\n`)], { type: 'text/csv;charset=utf-8' });
}
