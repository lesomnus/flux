import { FluxError, type LocalFile } from '@lesomnus/flux';

/** What the pickers of Expo and of the community give for a file, as it is. */
export interface PickedFile {
	uri: string;
	name?: string | null;
	fileName?: string | null;
	/** A media type. Those of `expo-image-picker`, `image` and `video`, are none and are passed over. */
	type?: string | null;
	mimeType?: string | null;
	size?: number | null;
	fileSize?: number | null;
	width?: number | null;
	height?: number | null;
}

const types: Record<string, string> = {
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	png: 'image/png',
	gif: 'image/gif',
	webp: 'image/webp',
	heic: 'image/heic',
	mp4: 'video/mp4',
	mov: 'video/quicktime',
	m4a: 'audio/mp4',
	mp3: 'audio/mpeg',
	pdf: 'application/pdf',
	txt: 'text/plain',
};

/**
 * Makes what `room.upload()`, `useUpload().add()` and `send({ files })` take of what was
 * picked. The server wants the exact size. When the picker does not say, or with
 * `measure`, for one that says it wrong, the file is read once for it, which has all of
 * it in memory for a moment.
 */
export async function deviceFile(picked: PickedFile, { measure = false } = {}): Promise<LocalFile> {
	const { uri, width, height } = picked;
	const name = picked.name || picked.fileName || nameOf(uri);
	const type =
		picked.mimeType || (picked.type?.includes('/') && picked.type) || types[/\.(\w+)$/.exec(name)?.[1]?.toLowerCase() ?? ''];
	const said = picked.size ?? picked.fileSize;
	return {
		uri,
		name,
		type: type || 'application/octet-stream',
		size: said && !measure ? said : await sizeOf(uri),
		...(width && height ? { width, height } : {}),
	};
}

function nameOf(uri: string): string {
	const last = uri.split(/[?#]/)[0]!.split('/').pop()!;
	try {
		return decodeURIComponent(last) || 'file';
	} catch {
		return last;
	}
}

async function sizeOf(uri: string): Promise<number> {
	try {
		const blob = await (await fetch(uri)).blob();
		const { size } = blob;
		// React Native holds the bytes until it is told.
		(blob as { close?: () => void }).close?.();
		return size;
	} catch (cause) {
		throw new FluxError('invalid', 'the file cannot be read', { cause });
	}
}
