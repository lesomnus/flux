// How long proof of work takes in a browser, as it is and with a slower processor that the
// browser pretends to have. docs/limits.md has what it said.
//
//   npm run build && node packages/elements/scripts/proof.ts [bits]
//
// site.ts says how it finds Playwright. Only Chromium can pretend.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { cpus } from 'node:os';
import { fileURLToPath } from 'node:url';

const bits = Number(process.argv[2] ?? 18);
const TIMES = 25;
const core = fileURLToPath(new URL('../../core/dist/', import.meta.url));
const site = createServer((req, res) => {
	if (req.url === '/') return void res.setHeader('Content-Type', 'text/html').end('<!doctype html><title>t</title>');
	readFile(core + req.url!.slice(1)).then((b) => res.setHeader('Content-Type', 'text/javascript').end(b), () => res.writeHead(404).end());
});
await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
const playwright = (await import(process.env['PLAYWRIGHT'] ?? 'playwright')) as any;
const executablePath = process.env['BROWSER_PATH'];
const browser = await playwright.chromium.launch(executablePath ? { executablePath } : {});
console.log(`${browser.version()} on ${cpus()[0]!.model} x${cpus().length} (${process.arch}), ${bits} bits, ${TIMES} puzzles each`);

for (const rate of [1, 4, 6]) {
	const page = await browser.newPage();
	await page.goto(`http://127.0.0.1:${(site.address() as AddressInfo).port}/`);
	const session = await page.context().newCDPSession(page);
	// It does not reach workers: what they take is that of the machine itself.
	await session.send('Emulation.setCPUThrottlingRate', { rate });
	const found = await page.evaluate(
		async ([bits, times]: [number, number]) => {
			const url = '/pow.js';
			const { solve, miner } = await import(url);
			const random = () => Array.from(crypto.getRandomValues(new Uint8Array(48)), (b) => 'abcdefghijklmnopqrstuvwxyzABCDEF0123456789'[b % 42]).join('');
			const speed = () => {
				const mine = miner(random(), 33);
				mine(0, 50_000);
				const began = performance.now();
				mine(50_000, 300_000);
				return 300_000 / (performance.now() - began);
			};
			const run = async (worker: false | undefined) => {
				const took: number[] = [];
				let longest = 0;
				let last = performance.now();
				const timer = setInterval(() => {
					longest = Math.max(longest, performance.now() - last);
					last = performance.now();
				}, 1);
				for (let i = 0; i < times; i++) {
					const began = performance.now();
					await solve({ puzzle: `v1.1790000000.${bits}.${random()}`, difficulty: bits }, { signal: new AbortController().signal, onProgress() {}, worker });
					took.push(performance.now() - began);
				}
				clearInterval(timer);
				took.sort((a, b) => a - b);
				const at = (p: number) => Math.round(took[Math.min(times - 1, Math.floor(p * times))]!);
				return { mean: Math.round(took.reduce((a, b) => a + b) / times), median: at(0.5), p95: at(0.95), blocked: Math.round(longest) };
			};
			return { speed: speed(), page: await run(false), worker: await run(undefined) };
		},
		[bits, TIMES] as [number, number],
	);
	const mean = 2 ** bits / found.speed / 1_000;
	console.log(`${rate}x slower: ${Math.round(found.speed)} hashes/ms, so ${mean.toFixed(2)} s on average`);
	console.log(`   on the page ${JSON.stringify(found.page)}\n   in a worker ${JSON.stringify(found.worker)}`);
	await page.close();
}
await browser.close();
site.close();
