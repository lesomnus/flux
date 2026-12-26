import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type Block, type Inline, maxDepth, parse, safeURL, toHTML, toText } from "../src/index.ts";

const attrs = 'rel="nofollow ugc noopener noreferrer" target="_blank"';
const a = (href: string, text = href) => `<a href="${href}" title="${href}" ${attrs}>${text}</a>`;

describe("toHTML", () => {
	it.each([
		["", ""],
		["  \n ", ""],
		["hi", "<p>hi</p>"],
		["a\nb\n\nc", "<p>a<br>b</p><p>c</p>"],
		["a\r\nb", "<p>a<br>b</p>"],
		["**b** *i* _i_ ~~s~~ ||x||", '<p><strong>b</strong> <em>i</em> <em>i</em> <s>s</s> <span class="flux-spoiler" tabindex="0">x</span></p>'],
		["***x***", "<p><strong><em>x</em></strong></p>"],
		["**a *b***", "<p><strong>a <em>b</em></strong></p>"],
		["**a *b** c*", "<p><strong>a *b</strong> c*</p>"],
		["*a **b**", "<p>*a <strong>b</strong></p>"],
		["snake_case_name 2 * 3 * 4", "<p>snake_case_name 2 * 3 * 4</p>"],
		["** a ** ****", "<p>** a ** ****</p>"],
		["\\*a\\* \\a", "<p>*a* \\a</p>"],
		["`**a**` ` ```b```", "<p><code>**a**</code> <code> </code>`<code>b</code>``</p>"],
		["`a` ``b", "<p><code>a</code> ``b</p>"],
		["```b``` `", "<p><code>b</code> `</p>"],
		["```js\n<b>\n\n**x**\n```\nafter", '<pre><code data-lang="js">&lt;b&gt;\n\n**x**</code></pre><p>after</p>'],
		["```\nopen", "<pre><code>open</code></pre>"],
		["> a\n> > b\nc", "<blockquote><p>a</p><blockquote><p>b</p></blockquote></blockquote><p>c</p>"],
		["- a\n- b\n  - c\n\n- d", "<ul><li><p>a</p></li><li><p>b</p><ul><li><p>c</p></li></ul></li><li><p>d</p></li></ul>"],
		["3. a\n4. b\n- c", '<ol start="3"><li><p>a</p></li><li><p>b</p></li></ol><ul><li><p>c</p></li></ul>'],
		["born in\n84. ok", "<p>born in<br>84. ok</p>"],
		["[a **b**](https://x.example/(y))", `<p>${a("https://x.example/(y)", "a <strong>b</strong>")}</p>`],
		["(https://x.example/a_b_c).", `<p>(${a("https://x.example/a_b_c")}).</p>`],
		["**https://x.example/**", `<p><strong>${a("https://x.example/")}</strong></p>`],
		["[ ] do [x](https://x.example/)", `<p>[ ] do ${a("https://x.example/", "x")}</p>`],
		["[a *b] c*", "<p>[a <em>b] c</em></p>"],
		["[](https://x.example/)", `<p>[](${a("https://x.example/")})</p>`],
		["[m](mailto:a@x.example)", `<p>${a("mailto:a@x.example", "m")}</p>`],
		["![x](https://x.example/i.png)", `<p>!${a("https://x.example/i.png", "x")}</p>`],
		["<@p_1> :wave: at 10:30:45", '<p><span class="flux-mention" data-id="p_1">@p_1</span> :wave: at 10:30:45</p>'],
		["# a <b>x</b> &amp;", "<p># a &lt;b&gt;x&lt;/b&gt; &amp;amp;</p>"],
	])("%j", (body, html) => expect(toHTML(body)).toBe(html));

	it("takes names, emoji and images from the site", () => {
		const options = {
			images: true,
			name: (id: string) => (id === "p_1" ? "<Ann>" : undefined),
			emoji: (name: string) => (name === "wave" ? "https://x.example/w?a&b" : name === "evil" ? "javascript:alert(1)" : undefined),
		};
		expect(toHTML("<@p_1> :wave: :evil:", options)).toBe(
			'<p><span class="flux-mention" data-id="p_1">@&lt;Ann&gt;</span> ' +
				'<img class="flux-emoji" src="https://x.example/w?a&amp;b" alt=":wave:" title=":wave:"> :evil:</p>',
		);
		expect(toHTML('![a"b](https://x.example/i.png)', options)).toBe(
			'<p><img class="flux-image" src="https://x.example/i.png" alt="a&quot;b" loading="lazy" referrerpolicy="no-referrer"></p>',
		);
		expect(toHTML("![a](http://x.example/i.png)", options)).not.toContain("<img");
	});

	it("is markdown without images when nothing is said", () => {
		expect(toHTML("**a** ![pic](https://x.example/i.png)")).toBe(`<p><strong>a</strong> !${a("https://x.example/i.png", "pic")}</p>`);
	});

	it("finds only links, emoji and mentions in plain text", () => {
		expect(toHTML("**a** `b`\n\n> https://x.example/", { format: "plain" })).toBe(
			`<p>**a** \`b\`<br><br>&gt; ${a("https://x.example/")}</p>`,
		);
	});

	it.each([
		"javascript:alert(1)",
		"JaVaScRiPt:alert(1)",
		"java\u0001script:alert(1)",
		"\u0001javascript:alert(1)",
		"data:text/html,x",
		"vbscript:x",
		"file:///etc/passwd",
		"//x.example",
		"/path",
		"https://u:p@x.example",
		"javascript&colon;alert(1)",
	])("does not link to %j", (url) => {
		expect(safeURL(url)).toBeNull();
		expect(toHTML(`[x](${url})`)).not.toContain("<a");
		// Nor when a tree says so that no text made.
		const tree: Block[] = [{ type: "paragraph", children: [{ type: "link", href: url, children: [{ type: "text", text: "x" }] }] }];
		expect(toHTML(tree)).toBe("<p>x</p>");
	});

	it("links to a path with an @ in it", () => {
		expect(safeURL("https://x.example/@ada?to=b@c#@d")).toBe("https://x.example/@ada?to=b@c#@d");
		expect(safeURL("https://x.example?to=b@c")).toBe("https://x.example/?to=b@c");
		expect(safeURL("mailto:a@x.example")).toBe("mailto:a@x.example");
	});

	it("leaves out what is no node, and what is too deep", () => {
		expect(toHTML([{ type: "script", text: "x" } as unknown as Block])).toBe("");
		let deep: Inline = { type: "text", text: "bottom" };
		for (let i = 0; i < 100_000; i++) deep = { type: "bold", children: [deep] };
		expect(toHTML([{ type: "paragraph", children: [deep] }])).not.toContain("bottom");
		expect(toText([{ type: "paragraph", children: [deep] }])).toBe("");
	});
});

describe("toText", () => {
	it.each([
		["**a** `b` ||c|| [d](https://x.example/) https://x.example", "a b ▒▒▒ d (https://x.example/) https://x.example"],
		["> a\n> b\n\n- c\n  - d\n2. e", "> a\n> b\n\n- c\n  - d\n\n2. e"],
		["```\n<x>\n```", "<x>"],
	])("%j", (body, text) => expect(toText(body)).toBe(text));

	it("shows spoilers when asked to, and no URLs", () => {
		expect(toText("||a|| [d](https://x.example/)", { spoiler: null, urls: false })).toBe("a d");
	});
});

/** The tags of a fragment, if it is made of nothing but what toHTML may write, in good order. */
function check(html: string): number {
	const attr = {
		a: /^ href="(?:https?:\/\/|mailto:)[^"<>]*" title="[^"<>]*" rel="[a-z ]+" target="_blank"$/,
		span: /^ class="flux-(?:spoiler" tabindex="0|mention" data-id="[\w:-]+)"$/,
		img: /^ class="flux-image" src="https:\/\/[^"<>]*" alt="[^"<>]*" loading="lazy" referrerpolicy="no-referrer"$/,
		code: /^(?: data-lang="[\w+#.-]+")?$/,
		ol: /^(?: start="\d+")?$/,
	} as Record<string, RegExp>;
	const stack: string[] = [];
	let most = 0;
	const rest = html.replace(/<(\/?)([a-z]+)((?: [a-z-]+="[^"<>]*")*)>/g, (_, end: string, tag: string, given: string) => {
		if (!/^(?:p|br|strong|em|s|code|pre|blockquote|ul|ol|li|a|span|img)$/.test(tag)) throw new Error(`tag ${tag}`);
		if (end) {
			if (stack.pop() !== tag) throw new Error(`order of ${tag}`);
		} else {
			if (!(attr[tag] ?? /^$/).test(given)) throw new Error(`attributes ${given}`);
			if (tag !== "br" && tag !== "img") stack.push(tag);
			most = Math.max(most, stack.length);
		}
		return "";
	});
	if (stack.length || /[<>"]/.test(rest)) throw new Error(`left over: ${rest}`);
	return most;
}

/** The same numbers each time, so that what fails fails again. */
function random(seed: number) {
	return (n: number) => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return Math.floor((seed / 2 ** 32) * n);
	};
}

const pieces = [
	..."*_~|`[]()<>!:\\\n\"'& ->#.1a한\u0000\u202e\ud800", "**", "~~", "||", "```", "\n```js\n", "\n> ", "\n- ", "\n  - ", "\n1. ", "](",
	"https://x.example/", "http://", "javascript:alert(1)", "[a](https://x.example/)", "![a](https://x.example/", "[x](javascript:alert(1))",
	"<script>alert(1)</script>", '" onmouseover="x', "<@p_1>", ":wave:", "&lt;", "data:text/html,", "<img src=x onerror=alert(1)>", "\t", "\r",
];

describe("the server", () => {
	// msg/markup makes the text of notifications, and has the same file to go by.
	// `UPDATE_TEXTS=1 npx vitest run packages/content` writes it anew.
	const file = new URL("../../../../msg/markup/testdata/text.json", import.meta.url);
	const text = (body: string) => toText(body, { urls: false, name: () => "…" });

	it("says the same in plain words", () => {
		if (process.env.UPDATE_TEXTS) {
			const next = random(23);
			const bodies = [
				"**a** ||b|| `c ||d||` \\||e||",
				"|| x ||secret||",
				"https://x.example/||a d||secret||",
				"[||a](https://x.example/) b||",
				"**a ||b** c||",
				"||a\nb||\n\n||c\n\nd||",
				"```\n||a||\n```\n> ||b||\n- ||c||\n  1. ||d||",
				"<@p_1> :wave: [x](https://x.example/(y)) [z](javascript:a) 안녕 _하_세요_",
			];
			while (bodies.length < 1500) {
				let body = "";
				for (let i = next(25); i >= 0; i--) body += next(4) ? pieces[next(pieces.length)]!.replace("\ud800", "한") : ["||", "|| ", " ||", "a||"][next(4)];
				bodies.push(body);
			}
			writeFileSync(file, `[\n${bodies.map((b) => JSON.stringify([b, text(b)])).join(",\n")}\n]\n`);
		}
		for (const [body, want] of JSON.parse(readFileSync(file, "utf8")) as [string, string][]) expect(text(body), body).toBe(want);
	});
});

describe("hostile texts", () => {
	it("never makes anything but its own HTML", () => {
		const next = random(7);
		for (let n = 0; n < 30_000; n++) {
			let body = "";
			for (let i = next(40); i >= 0; i--) body += pieces[next(pieces.length)];
			for (const options of [{}, { images: true }, { format: "plain" } as const]) {
				let most = 0;
				try {
					most = check(toHTML(body, options));
				} catch (e) {
					throw new Error(`${JSON.stringify(body)}: ${e}`);
				}
				expect(most).toBeLessThan(2 * maxDepth + 10);
				toText(body, options);
			}
		}
	}, 60_000);

	it("loses no text", () => {
		// Of a text without marks that are taken out, every letter is still there.
		const next = random(11);
		for (let n = 0; n < 5000; n++) {
			let body = "";
			for (let i = next(30); i >= 0; i--) body += ["a", "b", "*", "_", "[", "]", "(", " ", "||", "~~", "`", "<", ":"][next(13)];
			const letters = (s: string) => s.replace(/[^ab]/g, "");
			expect(letters(toText(body, { spoiler: null })), body).toBe(letters(body));
		}
	});

	it.each(pieces.concat(["*a ", "**a", "[a](", "[a", "`a", "||a", "> ", ">", "- ", "  - ", "a_", "_a", "https://a)", ")", "***", "[*", "![", "<@"]))(
		"takes %j many times over",
		(piece) => {
			const body = piece.repeat(Math.ceil((64 * 1024) / piece.length));
			const at = performance.now();
			check(toHTML(body, { images: true }));
			toText(parse(body));
			expect(performance.now() - at).toBeLessThan(2000);
		},
	);
});
