// Uses the elements in a real browser, and takes the pictures in docs/.
//
//   npm run build && npm run browser -w @lesomnus/flux-elements
//
// site.ts says how it finds Playwright, and how to try another browser. FLUX_SHOTS is
// another directory for the pictures; they are of Chromium, so others put none in docs/.
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createFlux, type Flux } from '@lesomnus/flux';
import { at, browser, browserName, close, fake, loaded, open, problems, script, token } from './site.ts';

const shots = process.env['FLUX_SHOTS'] ?? at(browserName === 'chromium' ? '../docs' : `../dist/${browserName}`);
/** For the pictures that are only to be looked at. */
const more = process.env['FLUX_SHOTS'] ?? at(`../dist/${browserName}`);
await mkdir(shots, { recursive: true });
const axe = await readFile(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');

const clients: Flux[] = [];
const who = (board: string, sub: string, name: string, roles: string[] = []) => {
	const userToken = token(sub, name, roles);
	const flux = createFlux({ url: fake.url, board, userToken });
	clients.push(flux);
	return { flux, userToken };
};

/** Nothing on the page may be a serious obstacle to somebody. */
async function accessible(page: any, what: string): Promise<void> {
	await page.evaluate(axe);
	const found = await page.evaluate(async () => {
		const { violations } = await (window as any).axe.run(document, { resultTypes: ['violations'] });
		return violations
			.filter((v: any) => v.impact === 'serious' || v.impact === 'critical')
			.map((v: any) => `${v.id}: ${v.nodes.map((n: any) => `${n.target.flat().join(' ')} ${n.any[0]?.message ?? ''}`).join('; ')}`);
	});
	if (found.length > 0) problems.push(`${what}: ${found.join('\n')}`);
}
const step = (what: string) => console.log(`${((performance.now() - began) / 1000).toFixed(1)} s: ${what}`);
const began = performance.now();

const texts = {
	en: {
		names: ['Ada', 'Grace', 'Linus'],
		comments: ['Thank you for writing this up. The part about retention answered what I came for.', 'Is there more on this at https://example.com/docs?', 'I tried it on our site and it took five minutes.'],
		reply: 'Yes, the second half of that page is about it.',
		chat: ['Good morning!', 'The new build is up, please have a look.', 'It is much faster than yesterday.', 'Here is what it looks like now:', '@Ada could you check the numbers?', 'On it.'],
	},
	ko: {
		names: ['김하늘', '이도윤', '박서연'],
		comments: ['정리해 주셔서 감사합니다. 보관 기간에 대한 설명이 제가 찾던 내용이에요.', '더 자세한 내용은 https://example.com/docs 에 있나요?', '저희 사이트에 붙여 봤는데 5분 걸렸어요.'],
		reply: '네, 그 문서의 뒷부분에 나와 있어요.',
		chat: ['좋은 아침이에요!', '새 빌드 올렸으니 한번 봐 주세요.', '어제보다 훨씬 빨라졌네요.', '지금은 이렇게 보여요:', '@김하늘 숫자 좀 확인해 주실래요?', '지금 볼게요.'],
	},
};

const paint = await browser.newPage({ viewport: { width: 480, height: 270 } });
await paint.setContent('<body style="margin:0;height:100vh;background:linear-gradient(135deg,#2459d3,#0a7d5a 60%,#f2c14e)">');
const png: Buffer = await paint.screenshot();
await paint.close();

for (const [lang, t] of Object.entries(texts)) {
	const [ada, grace, linus] = t.names.map((name, i) => who('blog', `${lang}${i}`, name)) as ReturnType<typeof who>[];
	const post = (w: ReturnType<typeof who> | undefined) => w!.flux.room(`post-${lang}`);
	const first = await post(grace).send(t.comments[0]!);
	const second = await post(linus).send(t.comments[1]!);
	await post(ada).send(t.comments[2]!);
	await post(grace).send({ body: t.reply, thread: second.id });
	await post(ada).react(first, '👍');
	await post(linus).react(first, '👍');
	await post(ada).react(first, '🎉');

	const [a, g, l] = t.names.map((name, i) => who('chat', `${lang}${i}`, name, i === 2 ? ['moderator'] : [])) as ReturnType<typeof who>[];
	const lobby = (w: ReturnType<typeof who> | undefined) => w!.flux.room(`lobby-${lang}`);
	await lobby(g).send(t.chat[0]!);
	const pinned = await lobby(l).send(t.chat[1]!);
	await lobby(l).pin(pinned);
	const mine = await lobby(a).send(t.chat[2]!);
	await lobby(g).react(mine, '👍');
	const file = new File([new Uint8Array(png)], 'preview.png', { type: 'image/png' });
	const notes = new File(['one\n'.repeat(900)], 'notes.txt', { type: 'text/plain' });
	const picture = lobby(l).upload(file, { width: 480, height: 270 } as object);
	await lobby(l).send({ body: t.chat[3]!, files: [picture, notes] });
	await lobby(g).send({ body: t.chat[4]!, mentions: [(await a!.flux.open()).participant!.id] });
	await lobby(a).markRead(5);
	await lobby(g).send({ body: t.chat[5]!, replyTo: mine.id });

	for (const colorScheme of ['light', 'dark']) {
		const comments = await open(`<flux-comments board="blog" room="post-${lang}" sort="old" user-token="${ada!.userToken}"></flux-comments>`, { colorScheme }, lang);
		await comments.locator('flux-comments ol > li').nth(2).waitFor();
		await comments.locator('flux-comments [id^=replies-]').click();
		await comments.locator('flux-comments .replies li').waitFor();
		await accessible(comments, `comments ${lang} ${colorScheme}`);
		await comments.locator('flux-comments').screenshot({ path: `${shots}/comments-${lang}-${colorScheme}.png` });
		await comments.context().close();

		const chat = await open(`<flux-chat board="chat" room="lobby-${lang}" user-token="${a!.userToken}"></flux-chat>`, { colorScheme }, lang);
		await chat.evaluate(() => document.querySelector('flux-chat')!.style.setProperty('--flux-height', '680px'));
		await chat.locator('flux-chat li.message').nth(5).waitFor();
		await chat.waitForFunction(() => (document.querySelector('flux-chat')!.shadowRoot!.querySelector('.files img') as HTMLImageElement)?.naturalWidth > 0);
		const sub = lobby(g).subscribe();
		await sub.ready;
		lobby(g).setTyping(true);
		await chat.waitForFunction(() => document.querySelector('flux-chat')!.shadowRoot!.querySelector('.typing')!.textContent);
		await chat.waitForFunction(() => /\d/.test(document.querySelector('flux-chat')!.shadowRoot!.querySelector('.head .muted')!.textContent!));
		await accessible(chat, `chat ${lang} ${colorScheme}`);
		await chat.locator('flux-chat').screenshot({ path: `${shots}/chat-${lang}-${colorScheme}.png` });
		sub.close();
		await chat.context().close();
	}
}

step('elements shown');

// Who is here, on a narrow page too.
for (const [lang, t] of Object.entries(texts)) {
	for (const colorScheme of ['light', 'dark']) {
		const room = `here-${lang}-${colorScheme}`;
		const people = [...t.names, 'Bartholomew Featherstonehaugh the Third', 'Eve', 'Mallory', 'Niaj', 'Olivia', 'Peggy', 'Rupert'].map((name, i) => who('seen', `${room}${i}`, name));
		await Promise.all(people.slice(1).map((p) => p.flux.room(room).subscribe().ready));
		const page = await open(`<flux-chat board="seen" room="${room}" user-token="${people[0]!.userToken}"></flux-chat>`, { colorScheme, viewport: { width: 380, height: 640 } }, lang);
		await page.locator('flux-chat [part=present-more]').waitFor();
		assert.equal(await page.locator('flux-chat [part=person]').count(), 8);
		assert.ok(await page.evaluate(() => {
			const ul = document.querySelector('flux-chat')!.shadowRoot!.querySelector('[part=present]')!;
			return ul.scrollWidth <= ul.clientWidth;
		}), 'the row of who is here fits');
		await accessible(page, `who is here ${lang} ${colorScheme}`);
		await page.locator('flux-chat').screenshot({ path: `${more}/present-${lang}-${colorScheme}.png` });
		await page.context().close();
	}
}

step('who is here shown');

// Markup, a preview, polls, emoji and who is no person; made and pressed by a visitor.
fake.addEmoji('talk', 'party', png, 'image/png');
fake.addEmoji('rich', 'party', png, 'image/png');
const said = {
	en: {
		bot: ['Release bot', 'Version **2.4** is out. ||It has polls.||'],
		text: 'What is new, _in short_:\n\n- **polls**, also with `results: closed`\n- ~~plain~~ formatted text :party:\n\n> It took a while.\n\n```sh\nnpm run build\n```\nhttps://example.com/notes',
		card: ['Release notes', 'Everything that changed since the last version, and how to move to it.'],
		question: 'When shall we **meet**?',
		options: ['Monday', 'Tuesday', 'Another week, when everybody is back from their holidays'],
		write: ['Write a comment', 'Add a poll', 'Option'],
	},
	ko: {
		bot: ['릴리스 봇', '**2.4** 버전이 나왔어요. ||투표가 생겼어요.||'],
		text: '_짧게_ 정리하면:\n\n- **투표**, `results: closed` 도 돼요\n- ~~그냥~~ 꾸민 글 :party:\n\n> 오래 걸렸네요.\n\n```sh\nnpm run build\n```\nhttps://example.com/notes',
		card: ['릴리스 노트', '지난 버전 이후로 바뀐 모든 것과 옮겨 가는 방법.'],
		question: '언제 **만날까요**?',
		options: ['월요일', '화요일', '모두 휴가에서 돌아온 다음 주에'],
		write: ['댓글을 입력하세요', '투표 추가', '항목'],
	},
};
for (const [lang, t] of Object.entries(said)) {
	for (const board of ['talk', 'rich']) {
		const names = texts[lang as 'en'].names;
		const [a, g, l] = names.map((name, i) => who(board, `rich-${lang}${i}`, name)) as ReturnType<typeof who>[];
		const room = `rich-${lang}`;
		const by = (w: ReturnType<typeof who> | undefined) => w!.flux.room(room);
		fake.sayAs(board, room, { id: 'bot', name: t.bot[0]! }, t.bot[1]!);
		const m = await by(g).send(t.text);
		fake.preview(board, room, m.id, [{ url: 'https://example.com/notes', title: t.card[0]!, description: t.card[1]!, site_name: 'Example' }]);
		await by(g).react(m, ':party:');
		const asked = await by(l).send({ body: t.question, poll: { options: t.options, multiple: board === 'talk', named: true } });
		await by(g).vote(asked, 1);
		await by(l).vote(asked, board === 'talk' ? [0, 1] : 0);
		for (const colorScheme of ['light', 'dark']) {
			const tag = board === 'talk' ? 'flux-chat' : 'flux-comments';
			const page = await open(`<${tag} board="${board}" room="${room}" sort="old" user-token="${a!.userToken}"></${tag}>`, { colorScheme, viewport: { width: 640, height: 1400 } }, lang);
			const el = page.locator(tag);
			await page.evaluate((tag: string) => document.querySelector(tag)!.style.setProperty('--flux-height', '900px'), tag);
			await el.locator('.option').nth(2).waitFor();
			await page.waitForFunction((tag: string) => (document.querySelector(tag)!.shadowRoot!.querySelector('.body .flux-emoji') as HTMLImageElement)?.naturalWidth > 0, tag);
			await el.locator('.option').nth(1).click();
			if (board === 'talk') await el.locator('.poll .primary').click();
			await el.locator('.option[aria-pressed=true] .n').getByText(board === 'talk' ? '3 ·' : '2 ·').waitFor();
			await page.waitForTimeout(300);
			const hidden = () => el.locator('.flux-spoiler > span').evaluate((e: Element) => getComputedStyle(e).opacity);
			assert.equal(await hidden(), '0');
			await el.locator('.flux-spoiler').focus();
			assert.equal(await hidden(), '1', 'a spoiler shows to the keyboard');
			await page.evaluate((tag: string) => (document.querySelector(tag)!.shadowRoot!.activeElement as HTMLElement).blur(), tag);
			await accessible(page, `${tag} with markup ${lang} ${colorScheme}`);
			await el.screenshot({ path: `${shots}/content-${board === 'talk' ? 'chat' : 'comments'}-${lang}-${colorScheme}.png` });
			if (board === 'rich') {
				await el.getByRole('button', { name: t.write[1]!, exact: true }).first().click();
				await el.getByLabel(`${t.write[2]} 1`).fill(t.options[0]!);
				await page.keyboard.press('Enter');
				await page.keyboard.type(t.options[1]!);
				await el.getByLabel(t.write[0]!, { exact: true }).fill(t.question);
				await el.locator('#write-emoji').click();
				await el.locator('#write-pick .flux-emoji').waitFor();
				await accessible(page, `a new poll ${lang} ${colorScheme}`);
				await el.screenshot({ path: `${more}/new-poll-${lang}-${colorScheme}.png` });
				await el.locator('#write-pick button').first().click();
			}
			await page.context().close();
			await by(a).unvote(asked);
		}
	}
}
step('markup, polls and emoji');

// Rooms for members, conversations and blocks, by keyboard and by pointer.
const inside = {
	en: {
		title: 'Moving the office',
		lines: ['The new place has room for all of us.', 'I will bring the boxes on Friday.', 'Can we keep the old coffee machine?'],
		psst: ['Did you see the plan?', 'Yes. Let us talk after lunch.'],
		all: 'Lunch at noon?',
		ui: { members: 'Members', block: 'Block', unblock: 'Unblock', actions: 'Actions', back: 'Back', cannot: 'You cannot write to each other.', line: 'From somebody you blocked.', leave: 'Leave', gone: 'This is only for its members.' },
	},
	ko: {
		title: '사무실 이사',
		lines: ['새 사무실은 모두 들어갈 만큼 넓어요.', '금요일에 상자를 가져올게요.', '예전 커피 머신은 그대로 쓸 수 있을까요?'],
		psst: ['계획 보셨어요?', '네. 점심 먹고 이야기해요.'],
		all: '열두 시에 점심 어때요?',
		ui: { members: '멤버', block: '차단', unblock: '차단 해제', actions: '더 보기 메뉴', back: '뒤로', cannot: '서로 메시지를 보낼 수 없어요.', line: '차단한 사람의 메시지예요.', leave: '나가기', gone: '멤버만 볼 수 있어요.' },
	},
};
for (const [lang, t] of Object.entries(inside)) {
	for (const colorScheme of ['light', 'dark']) {
		const names = texts[lang as 'en'].names;
		const people = names.map((name, i) => who('circle', `in-${lang}-${colorScheme}${i}`, name));
		const [a, g, l] = people as [ReturnType<typeof who>, ReturnType<typeof who>, ReturnType<typeof who>];
		const ids = await Promise.all(people.map(async (p) => (await p.flux.open()).participant!.id));
		const ref = (i: number) => ({ user: `in-${lang}-${colorScheme}${i}` });
		const group = await a.flux.createRoom({ title: t.title, people: [ref(1), ref(2)] });
		for (const [i, line] of t.lines.entries()) await people[i]!.flux.room(group.name).send(line);
		const dm = (await g.flux.openDirect([ref(0)])).room;
		await dm.send(t.psst[0]!);
		await a.flux.room(dm.name).send(t.psst[1]!);
		await dm.send('👍');
		await (await l.flux.openDirect([ref(0), ref(1)])).room.send(t.all);
		const shoot = (el: any, name: string) => el.screenshot({ path: `${shots}/${name}-${lang}-${colorScheme}.png` });
		const button = (el: any, name: string) => el.getByRole('button', { name, exact: true });
		const page = await open(
			`<flux-chat id="room" board="circle" room="${group.name}" user-token="${a.userToken}"></flux-chat><br><flux-directs board="circle" user-token="${a.userToken}"></flux-directs>`,
			{ colorScheme, viewport: { width: 640, height: 1200 } },
			lang,
		);
		const chat = page.locator('#room');
		await chat.getByText(t.lines[2]!).waitFor();
		await button(chat, t.ui.members).press('Enter');
		await chat.locator('.members li').nth(2).waitFor();
		await page.waitForTimeout(200);
		await accessible(page, `members ${lang} ${colorScheme}`);
		await shoot(chat, 'members');

		const directs = page.locator('flux-directs');
		await directs.locator('.count').nth(1).waitFor();
		await shoot(directs, 'directs');
		await directs.locator('.direct', { hasText: names[1]! }).last().press('Enter');
		const inner = directs.locator('flux-chat');
		await inner.getByText(t.psst[0]!).waitFor();
		assert.equal(await page.evaluate(() => document.querySelector('flux-directs')!.shadowRoot!.activeElement?.id), 'back');
		await page.waitForTimeout(200);
		await accessible(page, `a conversation ${lang} ${colorScheme}`);
		await shoot(directs, 'direct');

		// Blocked in the conversation, and so in the room too.
		const theirs = inner.locator('li.message', { hasText: t.psst[0]! });
		await theirs.hover();
		await button(theirs, t.ui.actions).click();
		await button(theirs, t.ui.block).click();
		await inner.getByText(t.ui.cannot).waitFor();
		await chat.getByText(t.ui.line).first().waitFor();
		await page.waitForTimeout(200);
		await accessible(page, `blocked ${lang} ${colorScheme}`);
		await page.screenshot({ path: `${more}/blocked-${lang}-${colorScheme}.png` });
		await button(inner.locator('.foot'), t.ui.unblock).click();
		await inner.locator('#write').waitFor();
		await chat.getByText(t.lines[1]!).waitFor();
		await button(directs, t.ui.back).press('Enter');
		await directs.locator('.direct').first().waitFor();
		await page.waitForFunction(() => document.querySelector('flux-directs')!.shadowRoot!.activeElement?.id.startsWith('d-'));

		await button(chat, t.ui.leave).press('Enter');
		await page.keyboard.press('Enter');
		await chat.getByText(t.ui.gone).waitFor();
		await accessible(page, `not a member ${lang} ${colorScheme}`);
		await page.screenshot({ path: `${more}/left-${lang}-${colorScheme}.png` });
		assert.deepEqual((await g.flux.room(group.name).members()).members.map((m) => m.id).sort(), [ids[1], ids[2]].sort());
		await page.context().close();
	}
}
step('rooms for members and conversations');
// Anonymous, by keyboard: write, react, reply, edit, delete.
{
	const page = await open('<flux-comments board="blog" room="keys"></flux-comments><flux-count board="blog" room="keys" plain></flux-count>');
	const el = page.locator('flux-comments');
	const field = el.locator('#write');
	await field.focus();
	await page.keyboard.type('first');
	await page.keyboard.press('Control+Enter');
	await el.getByText('first', { exact: true }).waitFor();
	assert.equal(await page.evaluate(() => document.querySelector('flux-comments')!.shadowRoot!.activeElement?.id), 'write');
	await page.waitForFunction(() => document.querySelector('flux-count')!.shadowRoot!.textContent === '1');
	await el.getByRole('button', { name: 'React', exact: true }).press('Enter');
	await el.getByRole('button', { name: 'React with 👍' }).press('Enter');
	await el.getByRole('button', { name: '👍, 1' }).waitFor();
	await el.getByRole('button', { name: 'Reply' }).click();
	await page.keyboard.type('second');
	await page.keyboard.press('Control+Enter');
	await el.getByText('second', { exact: true }).waitFor();
	await el.getByRole('button', { name: 'Edit' }).first().click();
	await page.keyboard.press('End');
	await page.keyboard.type(' of all');
	await page.keyboard.press('Control+Enter');
	await el.getByText('first of all').waitFor();
	await el.getByRole('button', { name: 'Delete' }).first().press('Enter');
	await page.keyboard.press('Enter'); // the focus is on the button that says yes
	await el.getByText('This was deleted.').waitFor();
	await page.reload();
	await el.getByText('This was deleted.').waitFor();
	await page.context().close();
}

step('comments by keyboard');

/** What has the focus inside an element. */
const focused = (page: any, tag: string) =>
	page.evaluate((tag: string) => {
		const el = document.querySelector(tag)!.shadowRoot!.activeElement;
		return el && (el.getAttribute('aria-label') ?? (el.id || el.textContent));
	}, tag);
/** Presses Tab until something is reached. */
async function tabTo(page: any, tag: string, what: RegExp, key = 'Tab'): Promise<void> {
	for (let i = 0; i < 40; i++) {
		if (what.test((await focused(page, tag)) ?? '')) return;
		await page.keyboard.press(key);
	}
	assert.fail(`the keyboard does not reach ${what}`);
}

// Live comments: nothing moves until it is asked for.
for (const colorScheme of ['light', 'dark']) {
	const room = `live-${colorScheme}`;
	const [ada, grace] = [who('blog', 'live-a', 'Ada').flux.room(room), who('blog', 'live-g', 'Grace').flux.room(room)];
	const made = [];
	for (let i = 0; i < 12; i++) made.push(await (i % 2 ? ada : grace).send(`comment ${i}: ${texts.en.comments[i % 3]}`));
	const page = await open(`<flux-comments board="blog" room="${room}" live></flux-comments>`, { colorScheme });
	const el = page.locator('flux-comments');
	await el.getByText(/^comment 11/).waitFor();
	await page.waitForFunction(() => (document.querySelector('flux-comments') as any).flux.connection.getSnapshot().status === 'open');
	await page.waitForTimeout(200);
	await page.evaluate(() => scrollTo(0, 500));
	const top = () => el.getByText(/^comment 6/).evaluate((e: Element) => e.getBoundingClientRect().top);
	const before = await top();
	await ada.send('I was written while you read.');
	await grace.send('So was I.');
	await grace.react(made[8]!, '👍');
	await el.getByRole('button', { name: '2 new comments' }).waitFor();
	await el.getByRole('button', { name: '👍, 1' }).waitFor();
	assert.equal(await top(), before, 'new comments do not move what is read');
	await accessible(page, `live comments ${colorScheme}`);
	await page.screenshot({ path: `${shots}/comments-live-${colorScheme}.png` });
	await el.getByRole('button', { name: '2 new comments' }).press('Enter');
	await el.getByText('So was I.', { exact: true }).waitFor();
	assert.ok(await page.evaluate(() => /^m-/.test(document.querySelector('flux-comments')!.shadowRoot!.activeElement!.id)));
	assert.ok(await el.getByText('So was I.', { exact: true }).evaluate((e: Element) => e.getBoundingClientRect().top > 0), 'it goes to what is new');
	await page.context().close();
}
step('live comments');

// A chat by keyboard alone: react, answer, report, delete, attach, search.
for (const colorScheme of ['light', 'dark']) {
	const room = `keys-${colorScheme}`;
	const other = who('chat', 'other', 'Bea').flux.room(room);
	const first = await other.send('press me');
	const page = await open(`<flux-chat board="chat" room="${room}"></flux-chat>`, { colorScheme });
	const el = page.locator('flux-chat');
	await el.getByText('press me').waitFor();
	await el.locator('#write').focus();
	await tabTo(page, 'flux-chat', /^Actions$/, 'Shift+Tab');
	await page.keyboard.press('Enter');
	await page.waitForFunction(() => document.querySelector('flux-chat')!.shadowRoot!.activeElement?.getAttribute('aria-label') === 'React with 👍');
	await accessible(page, `chat menu ${colorScheme}`);
	await page.keyboard.press('Enter');
	await el.getByRole('button', { name: '👍, 1' }).waitFor();
	await tabTo(page, 'flux-chat', /^Report$/);
	await page.keyboard.press('Enter');
	await el.locator('.acts').getByText('Reported').waitFor();
	assert.equal(await focused(page, 'flux-chat'), `m-${first.id}`, 'the focus stays at the message');
	await page.keyboard.press('Escape');
	await el.locator('.acts').getByText('Reported').waitFor({ state: 'detached' });
	assert.equal(await focused(page, 'flux-chat'), 'Actions');
	await page.keyboard.press('Enter');
	await tabTo(page, 'flux-chat', /^Reply$/);
	await page.keyboard.press('Enter');
	await el.getByText('Replying to Bea: press me').waitFor();
	await page.keyboard.type('pressed');
	await page.keyboard.press('Enter');
	await el.locator('.message .quote').waitFor();
	await accessible(page, `chat with an answer ${colorScheme}`);

	// The dialog for files is the system's; the button that opens it is reached.
	const choosing = page.waitForEvent('filechooser'); // it takes a moment until it is waited for
	await tabTo(page, 'flux-chat', /^Attach files$/, 'Shift+Tab');
	await page.waitForTimeout(100);
	await page.keyboard.press('Enter');
	await (await choosing).setFiles([
		{ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') },
		{ name: 'b.txt', mimeType: 'text/plain', buffer: Buffer.from('b') },
	]);
	await el.locator('.uploads li').nth(1).waitFor();
	await page.waitForFunction(() => document.querySelector('flux-chat')!.shadowRoot!.activeElement?.id === 'write');
	await accessible(page, `chat with files ${colorScheme}`);
	await tabTo(page, 'flux-chat', /^Remove a.txt$/);
	await page.keyboard.press('Enter');
	await page.waitForFunction(() => document.querySelector('flux-chat')!.shadowRoot!.querySelectorAll('.uploads li').length === 1);
	assert.equal(await focused(page, 'flux-chat'), 'Write a message');
	await page.keyboard.press('Enter');
	await el.locator('.files a[href^=http]').waitFor();

	await tabTo(page, 'flux-chat', /^Search messages$/, 'Shift+Tab');
	await page.keyboard.press('Enter');
	await page.waitForFunction(() => document.querySelector('flux-chat')!.shadowRoot!.activeElement?.id === 'query');
	await page.keyboard.type('press');
	await el.locator('.found li').nth(1).waitFor();
	await accessible(page, `search ${colorScheme}`);
	await tabTo(page, 'flux-chat', /press me$/);
	await page.keyboard.press('Enter');
	await page.waitForFunction((id: string) => document.querySelector('flux-chat')!.shadowRoot!.activeElement?.id === `m-${id}`, first.id);

	// Many at once are not read out one by one.
	await page.evaluate(() => {
		const said: string[] = ((window as any).said = []);
		const live = document.querySelector('flux-chat')!.shadowRoot!.querySelector('[aria-live=polite]')!;
		new MutationObserver(() => said.push(live.textContent!)).observe(live, { childList: true, subtree: true });
	});
	for (let i = 0; i < 40; i++) {
		await other.send(`quickly ${i}`);
		await page.waitForTimeout(20);
	}
	await page.waitForFunction(() => (window as any).said.some((s: string) => /new messages$/.test(s)), undefined, { timeout: 12_000 });
	const said: string[] = await page.evaluate(() => (window as any).said);
	assert.ok(said.length <= 3, `a screen reader is told ${said.length} times: ${said.join(' | ')}`);
	await page.context().close();
}
step('a chat by keyboard');
// A long chat keeps its place, sticks to its end, and takes a picture that is pasted.
{
	const other = who('chat', 'other', 'Bea').flux.room('long');
	for (let i = 0; i < 130; i++) await other.send(`message ${i}`);
	const page = await open('<flux-chat board="chat" room="long"></flux-chat>');
	const el = page.locator('flux-chat');
	const place = () =>
		page.evaluate(() => {
			const log = document.querySelector('flux-chat')!.shadowRoot!.querySelector('.log')!;
			return { top: log.scrollTop, left: log.scrollHeight - log.scrollTop - log.clientHeight };
		});
	const topOf = (text: string) => el.getByText(text, { exact: true }).evaluate((e: Element) => e.getBoundingClientRect().top);
	await el.getByText('message 129', { exact: true }).waitFor();
	assert.ok((await place()).left < 2, 'it begins at the end');
	await other.send('message 130');
	await el.getByText('message 130', { exact: true }).waitFor();
	assert.ok((await place()).left < 2, 'it stays there');

	await page.evaluate(() => (document.querySelector('flux-chat')!.shadowRoot!.querySelector('.log')!.scrollTop = 30));
	const before = await topOf('message 81');
	await el.getByText('message 60', { exact: true }).waitFor({ state: 'attached' });
	assert.ok(Math.abs((await topOf('message 81')) - before) < 3, 'older messages do not move what is read');
	await other.send('news');
	await el.getByRole('button', { name: /New messages/ }).click();
	await el.getByText('news', { exact: true }).waitFor();
	await page.waitForFunction(() => {
		const log = document.querySelector('flux-chat')!.shadowRoot!.querySelector('.log')!;
		return log.scrollHeight - log.scrollTop - log.clientHeight < 2;
	});
	assert.equal(await el.locator('.rule.new').count(), 1);

	await el.locator('#write').focus();
	await el.getByRole('button', { name: 'Attach files' }).waitFor();
	await page.evaluate((bytes: number[]) => {
		const data = new DataTransfer();
		data.items.add(new File([new Uint8Array(bytes)], 'pasted.png', { type: 'image/png' }));
		const field = document.querySelector('flux-chat')!.shadowRoot!.getElementById('write')!;
			// Firefox leaves the files out of an event that a script makes.
			const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
			Object.defineProperty(event, 'clipboardData', { value: data });
			field.dispatchEvent(event);
	}, [...png]);
	await el.locator('.uploads li').waitFor();
	await el.locator('.uploads').screenshot({ path: `${more}/uploads.png` });
	await page.keyboard.type('look');
	await page.keyboard.press('Enter');
	await page.waitForFunction(() => {
		const img = document.querySelector('flux-chat')!.shadowRoot!.querySelector('.files img') as HTMLImageElement | null;
		return img?.src.startsWith('http') && img.naturalWidth === 480;
	});
	assert.ok((await place()).left < 2, 'a picture does not push the end away');

	await el.getByRole('button', { name: 'Search messages' }).click();
	// The search is in a file that is loaded now: what is typed before its field is there goes nowhere.
	await page.waitForFunction(() => document.querySelector('flux-chat')!.shadowRoot!.activeElement?.id === 'query');
	await page.keyboard.type('"message 4"');
	await el.locator('.found li').first().waitFor();
	await el.screenshot({ path: `${shots}/search-en-light.png` });
	await el.locator('.found li button', { hasText: /message 4$/ }).click();
	await el.locator('.message.flash').waitFor();
	await page.waitForFunction(() => /message 4$/.test(document.querySelector('flux-chat')!.shadowRoot!.activeElement?.querySelector('.body')?.textContent ?? ''));

	const me = await page.evaluate(() => (document.querySelector('flux-chat') as any).flux.session.getSnapshot().participant.id);
	fake.restrict(me, { code: 'muted', until: new Date(Date.now() + 3_600_000).toISOString() });
	await el.getByText(/You cannot write here until/).waitFor();
	await page.context().close();
}

step('a long chat');

// With thousands of messages a few hundred are drawn, and what is read stays in its place.
{
	const names = ['Ada', 'Grace', 'Linus'];
	const n = 2_000;
	fake.say('chat', 'huge', Array.from({ length: n }, (_, i) => ({ name: names[Math.floor(i / 4) % 3]!, body: `line ${i}.${' and more of it'.repeat((i * 7) % 11)}` })));
	const page = await open('<flux-chat board="chat" room="huge"></flux-chat>');
	const el = page.locator('flux-chat');
	await el.getByText(`line ${n - 1}.`).waitFor();
	/** Scrolls like a visitor and gives the largest jump of what is in view, beyond the scrolling itself. */
	const scroll = (by: number, until: string) =>
		page.evaluate(
			async ([by, until]: [number, string]) => {
				const log = document.querySelector('flux-chat')!.shadowRoot!.querySelector('.log')!;
				const edge = log.getBoundingClientRect().top;
				const inView = () => [...log.querySelectorAll('.message')].find((r, i) => i > 0 && r.getBoundingClientRect().top >= edge)!;
				let worst = 0;
				let most = 0;
				for (let i = 0; i < 6_000; i++) {
					const row = inView();
					const was = row.getBoundingClientRect().top;
					const at = log.scrollTop;
					log.scrollTop += by;
					const moved = log.scrollTop - at;
					await new Promise(requestAnimationFrame);
					await new Promise((r) => setTimeout(r));
					if (row.isConnected) worst = Math.max(worst, Math.abs(row.getBoundingClientRect().top - (was - moved)));
					else worst = Infinity;
					const rows = [...log.querySelectorAll('.message')];
					most = Math.max(most, rows.length);
					if (rows.some((r) => r.textContent!.includes(until))) return { worst, most };
				}
				return { worst: NaN, most };
			},
			[by, until],
		);
	const up = await scroll(-300, 'line 0.');
	assert.ok(up.worst <= 1.5 && up.most <= 300, `up: ${JSON.stringify(up)}`);
	await el.getByRole('button', { name: /Newest messages/ }).waitFor();

	// Somebody edits a message above, and a new one comes: neither moves what is read.
	await page.evaluate(() => (document.querySelector('flux-chat')!.shadowRoot!.querySelector('.log')!.scrollTop = 1500));
	await page.waitForTimeout(100);
	const seen = await page.evaluate(() => {
		const log = document.querySelector('flux-chat')!.shadowRoot!.querySelector('.log')!;
		const edge = log.getBoundingClientRect().top;
		const row = [...log.querySelectorAll('.message')].find((r) => r.getBoundingClientRect().top > edge + 60)!;
		return { id: row.id, top: row.getBoundingClientRect().top };
	});
	const now = () => page.evaluate((id: string) => document.querySelector('flux-chat')!.shadowRoot!.getElementById(id)!.getBoundingClientRect().top, seen.id);
	const room = who('chat', 'Ada', 'Ada').flux.room('huge');
	const above = (await room.log({ limit: 3 }))[1]!;
	await room.edit(above, { body: `line 1. ${'It is much longer now. '.repeat(60)}` });
	await el.getByText('It is much longer now.').waitFor({ state: 'attached' });
	assert.ok(Math.abs((await now()) - seen.top) <= 1.5, 'an edit above does not move what is read');
	fake.say('chat', 'huge', [{ name: 'Grace', body: 'the newest' }]);
	await el.getByRole('button', { name: /New messages/ }).waitFor();
	assert.ok(Math.abs((await now()) - seen.top) <= 1.5, 'a new message does not move what is read');
	// So does a picture without a known size that is loaded late.
	await page.evaluate(() => ((document.querySelector('flux-chat')!.shadowRoot!.querySelector('.message .body') as HTMLElement).style.paddingBlockEnd = '333px'));
	await page.waitForTimeout(100);
	assert.ok(Math.abs((await now()) - seen.top) <= 1.5, 'what grows above does not move what is read');
	await page.screenshot({ path: `${more}/chat-long.png` });

	const down = await scroll(300, 'the newest');
	assert.ok(down.worst <= 1.5 && down.most <= 300, `down: ${JSON.stringify(down)}`);
	await page.evaluate(() => (document.querySelector('flux-chat')!.shadowRoot!.querySelector('.log')!.scrollTop = 1e9));
	fake.say('chat', 'huge', [{ name: 'Grace', body: 'the very newest' }]);
	await el.getByText('the very newest', { exact: true }).waitFor();
	await page.waitForTimeout(100);
	assert.ok(await page.evaluate(() => {
		const log = document.querySelector('flux-chat')!.shadowRoot!.querySelector('.log')!;
		return log.scrollHeight - log.scrollTop - log.clientHeight < 2;
	}), 'at the end it follows again');
	await page.context().close();
}
step('a chat of thousands');

// A message that was found far back: what is around it, by keyboard, with more on both sides as one scrolls.
for (const [lang, t] of Object.entries({
	en: { search: 'Search messages', around: 'You are looking at older messages.', latest: 'Back to the latest', gone: 'This message is not there any more.', fresh: 'New messages' },
	ko: { search: '메시지 검색', around: '이전 메시지를 보고 있어요.', latest: '최신 메시지로 돌아가기', gone: '더 이상 없는 메시지예요.', fresh: '새 메시지' },
})) {
	const room = `far-${lang}`;
	const n = 3_000;
	const say = (from: number, to: number) => fake.say('chat', room, Array.from({ length: to - from }, (_, i) => ({ name: ['Ada', 'Grace'][Math.floor((i + from) / 4) % 2]!, body: `line ${i + from}.${' and more of it'.repeat((i * 7) % 11)}` })));
	say(0, 1_000);
	const mod = who('chat', 'far-mod', 'Mod', ['moderator']).flux.room(room);
	const target = await mod.send('the needle');
	const other = await mod.send('a needle too');
	say(1_000, n);
	for (const colorScheme of ['light', 'dark']) {
		const page = await open(`<flux-chat board="chat" room="${room}"></flux-chat>`, { colorScheme }, lang);
		const el = page.locator('flux-chat');
		await el.getByText(`line ${n - 1}.`).waitFor();
		const reads = () => fake.requests.filter((r) => r.includes(room) && r.includes('view=log')).length;
		const search = async (what: string) => {
			await el.getByRole('button', { name: t.search }).click();
			await page.waitForFunction(() => document.querySelector('flux-chat')!.shadowRoot!.activeElement?.id === 'query');
			await page.keyboard.type(what);
			await el.locator('.found li').first().waitFor();
			await page.keyboard.press('Tab');
		};
		await search('"the needle"');
		const was = reads();
		await page.keyboard.press('Enter');
		await page.waitForFunction((id: string) => document.querySelector('flux-chat')!.shadowRoot!.activeElement?.id === `m-${id}`, target.id);
		await page.waitForTimeout(200);
		assert.equal(reads() - was, 2, 'a message far back takes two reads');
		await el.getByText(t.around).waitFor();
		const off = await page.evaluate(() => {
			const root = document.querySelector('flux-chat')!.shadowRoot!;
			const [log, row] = [root.querySelector('.log')!, root.querySelector('[aria-current=true]')!].map((x) => x.getBoundingClientRect()) as [DOMRect, DOMRect];
			return (row.top + row.bottom - log.top - log.bottom) / 2;
		});
		assert.ok(Math.abs(off) < 3, `the message is in the middle, not ${off} px off`);
		await accessible(page, `around a message ${lang} ${colorScheme}`);
		await el.screenshot({ path: `${more}/around-${lang}-${colorScheme}.png` });

		if (colorScheme === 'light') {
			// Scrolling on reads more, moves nothing that is in view, and holds so many at most.
			const go = (by: number, until: string) =>
				page.evaluate(
					async ([by, until]: [number, string]) => {
						const log = document.querySelector('flux-chat')!.shadowRoot!.querySelector('.log')!;
						const edge = log.getBoundingClientRect().top;
						let [worst, most] = [0, 0];
						for (let i = 0; i < 3_000; i++) {
							const row = [...log.querySelectorAll('.message')].find((r, i) => i > 0 && r.getBoundingClientRect().top >= edge)!;
							const top = row.getBoundingClientRect().top;
							const at = log.scrollTop;
							log.scrollTop += by;
							const moved = log.scrollTop - at;
							await new Promise(requestAnimationFrame);
							await new Promise((r) => setTimeout(r));
							worst = row.isConnected ? Math.max(worst, Math.abs(row.getBoundingClientRect().top - top + moved)) : Infinity;
							const rows = [...log.querySelectorAll('.message')];
							most = Math.max(most, rows.length);
							if (rows.some((r) => r.textContent!.includes(until))) return { worst, most };
						}
						return { worst: NaN, most };
					},
					[by, until],
				);
			const up = await go(-300, 'line 500.');
			assert.ok(up.worst <= 1.5 && up.most <= 300, `up from a message: ${JSON.stringify(up)}`);
			const down = await go(300, 'line 1500.');
			assert.ok(down.worst <= 1.5 && down.most <= 300, `down from a message: ${JSON.stringify(down)}`);

			// Nothing that comes meanwhile is read, until one goes back to it.
			fake.say('chat', room, [{ name: 'Grace', body: 'something fresh' }]);
			await el.locator('.around').getByText(t.fresh).waitFor();
			await el.locator('.log').focus();
			await tabTo(page, 'flux-chat', /^latest$/, 'Shift+Tab');
			assert.equal(await el.locator('#latest').textContent(), t.latest);
			await page.keyboard.press('Enter');
			await el.locator('.log').getByText('something fresh').waitFor();
			await el.locator('.rule.new').waitFor();
			assert.equal(await el.getByText(t.around).count(), 0);
		} else {
			// From the message itself one key does.
			await page.keyboard.press('Escape');
			await el.getByText(t.around).waitFor({ state: 'detached' });
			await search('needle too');
			await mod.redact(other);
			await page.keyboard.press('Enter');
			await el.getByRole('alert').getByText(t.gone).waitFor();
			assert.equal(await page.evaluate(() => document.querySelector('flux-chat')!.shadowRoot!.activeElement?.id), 'latest');
			await accessible(page, `a message that is gone ${lang}`);
			await page.keyboard.press('Enter');
			await el.getByText('something fresh').waitFor();
		}
		await page.context().close();
	}
}
step('around a message');

// Colours where the browser has no light-dark().
{
	script.change = (js) => js.replaceAll('light-dark(', 'not-there(');
	const at = (colorScheme: string, more = '') =>
		open(`<flux-chat board="chat" room="lobby-en" ${more}></flux-chat>`, { colorScheme }).then(async (page) => {
			await page.locator('flux-chat li.message').nth(5).waitFor();
			const colours = await page.evaluate(() => {
				const el = document.querySelector('flux-chat')!;
				return [getComputedStyle(el).backgroundColor, getComputedStyle(el.shadowRoot!.querySelector('.avatar')!).color].join(' ');
			});
			await accessible(page, `without light-dark() ${colorScheme} ${more}`);
			await page.context().close();
			return colours;
		});
	const [light, dark] = ['rgb(255, 255, 255) rgb(255, 255, 255)', 'rgb(22, 24, 29) rgb(255, 255, 255)'];
	assert.deepEqual([await at('light'), await at('dark'), await at('light', 'theme="dark"'), await at('dark', 'theme="light"')], [light, dark, dark, light]);
	script.change = (js) => js;
}
step('colours of an older browser');
// Pictures of who writes, from the site: one that is there, one that is not, an element, and one that the policy refuses.
{
	for (const [sub, name] of [['ada', 'Ada'], ['ghost', 'Grace'], ['drawn', 'Linus'], ['away', 'Vint']] as const) await who('known', sub, name).flux.room('faces').send(`from ${name}`);
	script.images = "'self'";
	const page = await open('<flux-comments board="known" room="faces" sort="old"></flux-comments>');
	const refused: string[] = [];
	page.on('console', (m: any) => m.text().includes('img-src') && refused.push(m.text()));
	await page.locator('flux-comments .avatar').nth(3).waitFor();
	await page.evaluate(() => {
		const star = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		star.setAttribute('viewBox', '0 0 10 10');
		star.append(document.createElementNS(star.namespaceURI, 'circle'));
		(star.firstChild as Element).setAttribute('r', '9');
		(window as any).FluxElements.configure({
			avatarFor: async ({ user }: { user?: string }) => (user === 'drawn' ? star : user === 'away' ? 'http://127.0.0.1:9/a.png' : `/people/${user}.svg`),
		});
	});
	await page.waitForFunction(() => {
		const faces = [...document.querySelector('flux-comments')!.shadowRoot!.querySelectorAll('.avatar')];
		return faces.map((a) => (a instanceof HTMLImageElement ? (a.naturalWidth > 0 ? 'picture' : 'wait') : (a.firstElementChild?.localName ?? a.textContent))).join() === 'picture,G,svg,V';
	});
	const sizes = await page.evaluate(() => [...document.querySelector('flux-comments')!.shadowRoot!.querySelectorAll('.avatar')].map((a) => `${a.getBoundingClientRect().width}x${a.getBoundingClientRect().height}`));
	assert.deepEqual(new Set(sizes), new Set(['32x32']), 'a picture is as large as the letter');
	await accessible(page, 'pictures of who writes');
	await page.locator('flux-comments').screenshot({ path: `${more}/faces.png` });
	await page.context().close();
	script.images = '';
	// The refusal is what this is about, and the only thing that was wrong.
	const mine = problems.filter((p) => /127\.0\.0\.1:9\//.test(p));
	assert.ok(mine.length + refused.length > 0, 'the policy refused one');
	for (const p of mine) problems.splice(problems.indexOf(p), 1);
}
step('pictures of who writes');
// What a page loads, and when.
{
	const names = () => loaded.splice(0).map((f) => f.replace(/^flux-elements\.|\.js$/g, '')).join(' ');
	await who('blog', 'plain', 'Ada').flux.room('plain').send('Nothing but words.');
	names();
	const plain = await open('<flux-comments board="blog" room="plain"></flux-comments>');
	await plain.getByText('Nothing but words.').waitFor();
	await plain.waitForTimeout(200);
	assert.equal(names(), 'iife', 'plain comments take the first file alone');
	await plain.locator('flux-comments').getByRole('button', { name: 'Emoji' }).hover();
	await plain.waitForTimeout(200);
	assert.equal(names(), 'rich', 'before it is pressed');
	await plain.locator('flux-comments').getByRole('button', { name: 'Emoji' }).click();
	await plain.locator('flux-comments').getByRole('button', { name: '👍' }).first().waitFor();
	assert.equal(names(), '');
	await plain.context().close();

	const poll = await open('<flux-comments board="rich" room="no-polls"></flux-comments>');
	await poll.locator('flux-comments').getByRole('button', { name: 'Add a poll' }).focus();
	await poll.waitForTimeout(200);
	assert.match(names(), /\bpoll\b/, 'the focus will do');
	await poll.context().close();

	const chat = await open('<flux-chat board="chat" room="plain"></flux-chat>');
	await chat.getByLabel('Write a message').waitFor();
	await chat.waitForTimeout(browserName === 'webkit' ? 1_000 : 300);
	assert.equal(names(), 'iife chat bell panels', 'its board has notifications, and a search, which comes once the page is idle');
	await chat.context().close();

	// One file, for who wants one.
	script.files = ['flux-elements.all.iife.js'];
	const all = await open(`<flux-comments board="rich" room="rich-en"></flux-comments><flux-chat board="chat" room="lobby-en"></flux-chat>`);
	await all.locator('flux-chat li.message').nth(5).waitFor();
	await all.locator('flux-comments pre').first().waitFor();
	assert.equal(names(), 'all.iife');
	await all.context().close();
	script.files = ['flux-elements.iife.js'];

	// A site that copied one file of them says so, and what can be read is read.
	const alone = await open('<p></p>');
	await alone.route('**/flux-elements.*', (r: any) => (r.request().url().includes('.iife.') ? r.continue() : r.abort()));
	await alone.evaluate(() => {
		for (const [tag, board, room] of [['flux-comments', 'rich', 'rich-en'], ['flux-chat', 'chat', 'plain']] as const) {
			const el = document.createElement(tag);
			el.setAttribute('board', board);
			el.setAttribute('room', room);
			document.body.append(el);
		}
	});
	await alone.locator('flux-comments').getByText('**polls**').waitFor();
	await alone.locator('flux-chat').getByRole('alert').waitFor();
	assert.ok(problems.length > 0 && problems.every((p) => /could not be loaded|ERR_FAILED|NetworkError|access control|Failed to load|importing/i.test(p)), problems.join('\n'));
	problems.length = 0;
	await alone.unroute('**/flux-elements.*');
	names();
	if (browserName === 'chromium') {
		await alone.locator('flux-chat').getByRole('button', { name: 'Try again' }).click();
		await alone.getByLabel('Write a message').waitFor();
	}
	names();
	await alone.context().close();
}
step('files loaded as they are needed');

// Counts alone, by the small script; then both scripts on a page, in either order.
{
	const { flux } = who('blog', 'counter', 'Counter');
	await flux.room('counted').send('one');
	const tags = '<ul><li><flux-count board="blog" room="counted"></flux-count><li><flux-count board="blog" room="empty" plain>…</flux-count></ul>';
	const shows = (page: any, text: string) =>
		page.waitForFunction((want: string) => [...document.querySelectorAll('flux-count')].map((c) => c.shadowRoot?.querySelector('[part=count]')?.textContent).join() === want, text);
	const { files } = script;
	const looks: string[] = [];
	const [small, whole] = ['flux-elements.count.iife.js', 'flux-elements.iife.js'];
	for (const both of [[small], [small, whole], [whole, small]]) {
		script.files = both;
		loaded.length = fake.requests.length = 0;
		const page = await open(tags + (both.length > 1 ? '<flux-comments board="blog" room="counted"></flux-comments>' : ''));
		await shows(page, '1 comment,0');
		if (both.length > 1) await page.locator('flux-comments .body', { hasText: 'one' }).waitFor();
		else {
			assert.deepEqual(loaded, both);
			// The page before had a chat, and what it asked for as it closed may arrive only now.
			assert.equal(fake.requests.filter((r) => !r.includes('/boards/chat/')).length, 1, 'one request for all counts');
		}
		looks.push(await page.evaluate(() => {
			const { display, font, color, backgroundColor } = getComputedStyle(document.querySelector('flux-count')!);
			return [display, font, color, backgroundColor].join();
		}));
		await page.context().close();
	}
	script.files = files;
	assert.equal(new Set(looks).size, 1, 'a count looks the same by either script');
}
step('counts by the small script');

// What keeps strangers off. The strict policy allows a worker of the page's own origin only.
for (const lang of ['en', 'ko'] as const) {
	const write = { en: ['Write a comment', 'Write a message', 'Cancel'], ko: ['댓글을 입력하세요', '메시지를 입력하세요', '취소'] }[lang];
	const pow = await open(`<flux-comments board="pow" room="r-${lang}"></flux-comments>`, {}, lang);
	let workers = 0;
	pow.on('worker', () => workers++);
	await pow.getByLabel(write[0]!).fill('hello');
	await pow.locator('flux-comments progress').waitFor();
	await accessible(pow, `proof of work ${lang}`);
	await pow.locator('flux-comments').screenshot({ path: `${more}/pow-${lang}.png` });
	await pow.keyboard.press('Control+Enter');
	await pow.locator('flux-comments .body', { hasText: 'hello' }).waitFor({ timeout: 60_000 });
	await pow.locator('flux-comments progress').waitFor({ state: 'detached', timeout: 60_000 });
	assert.equal(workers, 1, 'it is done in a worker');
	await pow.context().close();

	const captcha = await open(`<flux-chat board="captcha" room="r-${lang}"></flux-chat>`, {}, lang);
	await captcha.evaluate(() =>
		(window as any).FluxElements.configure({
			captcha: ({ container }: { container: HTMLElement }) =>
				new Promise<string>((solve) => {
					const b = document.createElement('button');
					b.textContent = 'I am a person';
					b.onclick = () => solve('good');
					container.append(b);
				}),
		}),
	);
	await captcha.getByLabel(write[1]!).fill('hello');
	await captcha.keyboard.press('Enter');
	const person = captcha.getByRole('button', { name: 'I am a person' });
	await person.waitFor();
	await captcha.locator('flux-chat').getByRole('button', { name: write[2]! }).waitFor();
	await accessible(captcha, `a captcha ${lang}`);
	await captcha.locator('flux-chat').screenshot({ path: `${more}/captcha-${lang}.png` });
	await person.click();
	await captcha.locator('flux-chat .body', { hasText: 'hello' }).waitFor();
	await person.waitFor({ state: 'detached' });
	await captcha.context().close();

	const slow = await open(`<flux-chat board="slow" room="r-${lang}"></flux-chat>`, {}, lang);
	await slow.getByLabel(write[1]!).fill('one');
	await slow.keyboard.press('Enter');
	await slow.locator('flux-chat button[aria-disabled=true]').waitFor();
	await slow.getByLabel(write[1]!).fill('two');
	await accessible(slow, `slow mode ${lang}`);
	await slow.locator('flux-chat').screenshot({ path: `${more}/slow-${lang}.png` });
	await slow.context().close();
}
// In one file there is no worker that the policy allows, so the page does it itself.
{
	script.files = ['flux-elements.all.iife.js'];
	const page = await open('<flux-comments board="quick" room="r"></flux-comments>');
	await page.getByLabel('Write a comment').fill('hello');
	await page.keyboard.press('Control+Enter');
	await page.locator('flux-comments .body', { hasText: 'hello' }).waitFor();
	await page.waitForTimeout(200);
	assert.ok(problems.every((p) => /worker|blob:|Content.Security.Policy|script-src/i.test(p)), problems.join('\n'));
	problems.length = 0;
	await page.context().close();
	script.files = ['flux-elements.iife.js'];
}
step('proof of work, a captcha and slow mode');

// A page that is reloaded while it sends, before the server has the message and after.
for (const reached of [false, true]) {
	const room = `left-${reached}`;
	const page = await open(`<flux-comments board="blog" room="${room}"></flux-comments>`);
	let release!: () => void;
	const released = new Promise<void>((r) => (release = r));
	let asked = 0;
	const events = (url: URL) => url.pathname.endsWith('/events');
	await page.route(events, async (route: any) => {
		if (route.request().method() !== 'POST') return route.continue();
		asked++;
		// The first is of the page that is left: its answer comes when nobody waits for it.
		const res = reached || asked > 1 ? await route.fetch() : null;
		await released;
		await (res ? route.fulfill({ response: res }) : route.abort()).catch(() => {});
	});
	await page.getByLabel('Write a comment').fill('do not lose me');
	await page.keyboard.press('Control+Enter');
	const mine = page.locator('flux-comments .body', { hasText: 'do not lose me' });
	await mine.waitFor();
	const reader = createFlux({ url: fake.url, board: 'blog', seed: null });
	clients.push(reader);
	const stored = async () => (await reader.room(room).log()).length;
	while (asked < 1 || (reached && (await stored()) === 0)) await page.waitForTimeout(10);
	assert.equal(await stored(), reached ? 1 : 0);

	await page.reload();
	await mine.waitFor();
	release();
	await page.waitForFunction(() => localStorage.getItem('flux.outbox.blog') === null);
	await page.waitForTimeout(200);
	assert.equal(await mine.count(), 1, 'the message is there once');
	assert.equal(await stored(), 1, 'and was stored once');
	await page.reload();
	await mine.waitFor();
	assert.equal(await mine.count(), 1);
	await page.context().close();
}
step('a reload while a message is sent');

// Right to left, narrow, and what a page with accounts says.
{
	const page = await open('<flux-comments board="members" room="r"></flux-comments><br><flux-chat board="chat" room="lobby-en"></flux-chat>', { viewport: { width: 340, height: 900 } }, 'ar', 'rtl');
	await page.getByText('Sign in to write here.').waitFor();
	await page.locator('flux-chat li.message').nth(5).waitFor();
	await page.waitForTimeout(300);
	const left = await page.evaluate(() => {
		const log = document.querySelector('flux-chat')!.shadowRoot!.querySelector('.log')!;
		return log.scrollHeight - log.scrollTop - log.clientHeight;
	});
	assert.ok(left < 2, 'a narrow chat is at its end');
	const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
	await page.screenshot({ path: `${more}/rtl.png` });
	assert.ok(wide <= 0, 'nothing sticks out');
	await page.context().close();
}

step('right to left');
assert.deepEqual(problems, []);
for (const c of clients) c.close();
await close();
console.log(`all of it works in ${browserName}; pictures are in ${shots}`);
