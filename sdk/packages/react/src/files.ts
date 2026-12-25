import type { FileInfo, FileLimits, FluxError, LocalFile, Upload, UploadListSnapshot } from '@lesomnus/flux';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useFlux } from './context.ts';
import { useStore } from './use-store.ts';

/** Files next to a form: `uploads` has the progress and the error of each, by its `key`. */
export interface UploadState extends UploadListSnapshot {
	/** What this visitor may attach; null when that is nothing, and until a session is open. */
	limits: FileLimits | null;
	/** Starts to upload files, from an `<input type="file">`, a drop or a paste. */
	add: (files: Iterable<Blob | LocalFile>) => void;
	/** Cancels one and takes it away. */
	remove: (key: string) => void;
	/** Uploads one again that failed. */
	retry: (key: string) => void;
	/** Empties the list for `send({ files: take() })`, which waits for those not there yet. Those that failed stay. */
	take: () => Upload[];
	/** Cancels all. */
	clear: () => void;
}

/** The files picked for a message to a room. What was not sent is cancelled when the component goes. */
export function useUpload(name: string): UploadState {
	const flux = useFlux();
	const room = flux.room(name);
	const { list, actions } = useMemo(() => {
		const list = room.uploadList();
		return {
			list,
			actions: {
				add: (files: Iterable<Blob | LocalFile>) => list.add(files),
				remove: (key: string) => list.remove(key),
				retry: (key: string) => list.retry(key),
				take: () => list.take(),
				clear: () => list.clear(),
			},
		};
	}, [room]);
	useEffect(() => () => list.clear(), [list]);
	return { ...useStore(list), limits: useStore(flux.session).board?.files ?? null, ...actions };
}

export interface FileUrlState {
	/** For the `src` or `href`; null when there is none. */
	url: string | null;
	/** For the `onError` of what shows the file: asks for a new url, once per url. */
	onError: () => void;
	/** Whether the file does not load with a new url either. */
	failed: boolean;
	error: FluxError | null;
}

const fresh = { for: '', url: null as string | null, tried: false, failed: false, error: null as FluxError | null };

/** The url of a file of a message in a room. It expires on boards without public reads, and `onError` gets another. */
export function useFileUrl(name: string, file: FileInfo): FileUrlState {
	const room = useFlux().room(name);
	const { id } = file;
	const key = `${name}\n${id}\n${file.url}`;
	const [kept, setState] = useState(fresh);
	const state = kept.for === key ? kept : fresh;
	const onError = useCallback(() => {
		if (state.tried) return setState({ ...state, for: key, failed: true });
		setState({ ...fresh, for: key, tried: true });
		const done = (change: Partial<typeof fresh>) => setState((s) => (s.for === key ? { ...s, ...change } : s));
		room.fileUrl(id).then(
			(url) => done(url ? { url } : { failed: true }),
			(e: unknown) => done({ failed: true, error: e as FluxError }),
		);
	}, [room, id, key, state]);
	return { url: state.url ?? file.url, onError, failed: state.failed, error: state.error };
}
