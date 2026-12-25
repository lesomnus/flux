import { expect, it } from 'vitest';

it('can be imported where there is no DOM', async () => {
	expect(globalThis.document).toBeUndefined();
	const { ko, FluxChat } = await import('@lesomnus/flux-elements');
	expect(ko.reply).toBe('답글');
	expect(FluxChat).toBeTypeOf('function');
	const { FluxCount } = await import('@lesomnus/flux-elements/count');
	expect(FluxCount).toBeTypeOf('function');
});
