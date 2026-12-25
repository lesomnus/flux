import { createFlux, type Flux, type FluxOptions } from '@lesomnus/flux';
import { FaultyNet, startTarget, type TestTarget } from '@lesomnus/flux-testing';
import { afterAll, afterEach, beforeAll } from 'vitest';

export interface TestClient extends Flux {
	net: FaultyNet;
}

/** Sets a server up for a file, and makes clients that are closed after each test. */
export function setup() {
	let target: TestTarget;
	const open: Flux[] = [];
	beforeAll(async () => {
		target = await startTarget();
	});
	afterEach(() => {
		for (const f of open.splice(0)) f.close();
	});
	afterAll(() => target?.stop());

	return {
		get target() {
			return target;
		},
		client(options: Partial<FluxOptions> = {}): { flux: Flux; net: FaultyNet } {
			const net = new FaultyNet();
			const flux = createFlux({
				url: target.url,
				board: target.chat,
				seed: crypto.randomUUID(),
				fetch: net.fetch,
				WebSocket: net.WebSocket,
				retryDelay: 20,
				...options,
				socket: { minDelay: 20, maxDelay: 200, ...options.socket },
			});
			open.push(flux);
			return { flux, net };
		},
	};
}
