import { cleanup } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

afterEach(cleanup);

// What jsdom lacks of a dialog.
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
	this.setAttribute('open', '');
};
HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
	this.removeAttribute('open');
};
window.scrollTo = vi.fn() as typeof window.scrollTo;

// jsdom's files cannot be read as a stream.
Blob.prototype.stream ??= function (this: Blob) {
	return new ReadableStream({
		start: async (c) => {
			c.enqueue(new Uint8Array(await this.arrayBuffer()));
			c.close();
		},
	});
} as typeof Blob.prototype.stream;
