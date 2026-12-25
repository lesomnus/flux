// Measures a chat with much history, in Chromium. The numbers in docs/limits.md are from here.
//
//   npm run build && node packages/elements/scripts/long.ts 5000 20000
import { close, fake, open } from './.site-before.ts';

const sizes = process.argv.slice(2).map(Number);
const names = ['Ada', 'Grace', 'Linus', 'Barbara'];
const words = 'the build is up and it looks much better than yesterday so please try it when you have a moment'.split(' ');
const said = (i: number) => `message ${i} ${words.slice(0, (i * 7) % words.length).join(' ')}`;

for (const n of sizes.length ? sizes : [5_000, 20_000]) {
	const room = `long-${n}`;
	fake.say('chat', room, Array.from({ length: n }, (_, i) => ({ name: names[Math.floor(i / 3) % 4]!, body: said(i) })));

	const began = performance.now();
	const page = await open(`<flux-chat board="chat" room="${room}"></flux-chat>`);
	page.setDefaultTimeout(600_000);
	await page.locator('flux-chat').getByText(`message ${n - 1} `).waitFor();
	const opened = performance.now() - began;

	await page.evaluate(() => {
		const w = window as any;
		w.tasks = [];
		new PerformanceObserver((l) => l.getEntries().forEach((e) => w.tasks.push(e.duration))).observe({ entryTypes: ['longtask'] });
		w.log = document.querySelector('flux-chat')!.shadowRoot!.querySelector('.log');
	});
	const tasks = async () => {
		// They are told of when they are over.
		await page.evaluate(() => new Promise((r) => requestIdleCallback(() => setTimeout(r, 200))));
		const all: number[] = await page.evaluate(() => (window as any).tasks.splice(0));
		return `${all.length} long tasks, ${Math.round(all.reduce((a, b) => a + b, 0))} ms, longest ${Math.round(Math.max(0, ...all))} ms`;
	};
	const cdp = await page.context().newCDPSession(page);
	await cdp.send('Performance.enable');
	const memory = async () => {
		await cdp.send('HeapProfiler.collectGarbage');
		const { metrics } = await cdp.send('Performance.getMetrics');
		const of = (name: string) => metrics.find((m: any) => m.name === name).value;
		const rows = await page.evaluate(() => (window as any).log.querySelectorAll('.message').length);
		return `${(of('JSHeapUsedSize') / 1e6).toFixed(1)} MB of JS heap, ${of('Nodes')} nodes, ${rows} rows`;
	};
	console.log(`\n${n} messages\n  opened in ${Math.round(opened)} ms; ${await memory()}`);

	const [back, reached]: [number, string] = await page.evaluate(async () => {
		const { log } = window as any;
		const t = performance.now();
		const first = () => log.querySelector('.message .body')?.textContent ?? '';
		// Five minutes are enough to know.
		while (!/^message 0\b/.test(first()) && performance.now() - t < 300_000) {
			const was = first();
			log.scrollTop = log.scrollTop === 0 ? 20 : 0;
			for (let i = 0; i < 100 && first() === was; i++) await new Promise((r) => setTimeout(r, 10));
		}
		return [performance.now() - t, first().split(' ', 2).join(' ')];
	});
	console.log(`  scrolled back to ${reached} in ${Math.round(back)} ms: ${await tasks()}`);
	console.log(`  then ${await memory()}`);

	const frames: number[] = await page.evaluate(async () => {
		const { log } = window as any;
		const out: number[] = [];
		let last = await new Promise<number>(requestAnimationFrame);
		for (let i = 0; i < 300; i++) {
			log.scrollTop += 150;
			const now = await new Promise<number>(requestAnimationFrame);
			out.push(now - last);
			last = now;
		}
		return out;
	});
	frames.sort((a, b) => a - b);
	console.log(`  300 frames of scrolling: median ${frames[150]!.toFixed(1)} ms, 99th ${frames[297]!.toFixed(1)} ms; ${await tasks()}`);

	for (let i = 0; i < 20; i++) {
		fake.say('chat', room, [{ name: 'Ada', body: `live ${i}` }]);
		await page.waitForTimeout(100);
	}
	console.log(`  20 live messages, 10 a second: ${await tasks()}`);
	await page.context().close();
}
await close();
