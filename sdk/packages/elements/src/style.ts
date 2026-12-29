/** In the light, and in the dark. */
const palette = {
	bg: ['#ffffff', '#16181d'],
	fg: ['#1c1e21', '#e6e8eb'],
	muted: ['#5f6670', '#9ba3af'],
	surface: ['#f3f4f6', '#23262d'],
	border: ['#d9dce1', '#353a43'],
	accent: ['#2459d3', '#7fa6ff'],
	'on-accent': ['#ffffff', '#10131a'],
	danger: ['#b3261e', '#ff9a92'],
	mark: ['#fff5d6', '#3a3320'],
};
const colours = (pick: (light: string, dark: string) => string) =>
	Object.entries(palette)
		.map(([name, [light, dark]]) => `--_${name}: var(--flux-${name}, ${pick(light!, dark!)});`)
		.join('\n\t');

/* Browsers from before 2024 have no `light-dark()`. */
const older = `
	:host { ${colours((light) => light)} }
	:host([theme='dark']) { ${colours((_, dark) => dark)} }
	@media (prefers-color-scheme: dark) { :host(:not([theme='light'])) { ${colours((_, dark) => dark)} } }
`;

/** The element itself. It is all that a count needs. */
export const hostCss = /* css */ `
:host {
	color-scheme: light dark;
	${colours((light, dark) => `light-dark(${light}, ${dark})`)}
	--_radius: var(--flux-radius, 8px);
	--_gap: var(--flux-gap, 12px);
	display: block;
	box-sizing: border-box;
	background: var(--_bg);
	color: var(--_fg);
	font: var(--flux-font, 15px/1.5 system-ui, sans-serif);
	text-align: start;
}
:host([hidden]) { display: none; }
:host([theme='light']) { color-scheme: light; }
:host([theme='dark']) { color-scheme: dark; }
@supports not (color: light-dark(#000, #fff)) {${older}}
`;

/**
 * What a page can set is the `--flux-…` properties here and the parts. Only logical
 * directions are used, so the page's `dir` turns everything around.
 */
export const css = /* css */ `${hostCss}
*, *::before, *::after { box-sizing: border-box; }
button, textarea, select { font: inherit; color: inherit; }
button { cursor: pointer; background: none; border: 0; border-radius: calc(var(--_radius) / 2); padding: 4px 8px; min-block-size: 28px; }
button:disabled { cursor: default; opacity: .5; }
:focus-visible { outline: 2px solid var(--_accent); outline-offset: 1px; }
a { color: var(--_accent); }
ol, ul { list-style: none; margin: 0; padding: 0; }
p { margin: 0; }
.sr { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.head .small { font-weight: 400; }
.row { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; }
.grow { flex: 1; }
.muted { color: var(--_muted); }
.small { font-size: .867em; }
.primary { background: var(--_accent); color: var(--_on-accent); padding-inline: 14px; min-block-size: 32px; font-weight: 600; }
.link { color: var(--_muted); font-size: .867em; font-weight: 600; }
.link.danger, .error { color: var(--_danger); }
.notice { background: var(--_surface); border-radius: var(--_radius); padding: 10px 14px; color: var(--_muted); }

.composer { display: block; border: 1px solid var(--_border); border-radius: var(--_radius); padding: 8px; position: relative; }
.composer:focus-within { border-color: var(--_accent); }
.composer.over { outline: 2px dashed var(--_accent); }
.composer textarea { display: block; inline-size: 100%; border: 0; outline: 0; resize: none; background: none; padding: 4px 6px; min-block-size: 2.2em; max-block-size: 12em; overflow-y: auto; }
.composer textarea::placeholder { color: var(--_muted); opacity: 1; }
.composer .row { justify-content: flex-end; }
.icon { inline-size: 32px; block-size: 32px; padding: 0; display: inline-grid; place-items: center; }
.icon svg { inline-size: 18px; block-size: 18px; }
/* It comes later than the title, and makes nothing higher. */
.comments .bell { margin-block: -4px; }
.bell[aria-pressed='true'] { color: var(--_accent); }
.bell[aria-pressed='true'] svg { fill: currentcolor; }
.chat > .told { padding: 6px 14px; border-block-end: 1px solid var(--_border); }
.quote { border-inline-start: 3px solid var(--_border); padding-inline-start: 8px; color: var(--_muted); font-size: .867em; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; min-inline-size: 0; text-align: -webkit-match-parent; text-align: match-parent; }
.people { position: absolute; inset-block-end: 100%; inset-inline-start: 0; z-index: 1; min-inline-size: 180px; max-inline-size: 100%; background: var(--_bg); border: 1px solid var(--_border); border-radius: var(--_radius); padding: 4px; box-shadow: 0 4px 16px rgb(0 0 0 / .18); }
.people li { padding: 6px 10px; border-radius: calc(var(--_radius) / 2); cursor: pointer; }
.people li[aria-selected='true'] { background: var(--_surface); }

.uploads { display: flex; flex-wrap: wrap; gap: 8px; padding: 4px 6px; }
.uploads li { display: flex; align-items: center; gap: 6px; background: var(--_surface); border-radius: calc(var(--_radius) / 2); padding: 4px 4px 4px 8px; max-inline-size: 100%; }
.uploads img { inline-size: 32px; block-size: 32px; object-fit: cover; border-radius: 4px; }
.name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-inline-size: 180px; }
[aria-disabled="true"] { opacity: .5; cursor: default; }
.checks { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; padding: 4px 6px; }
p.wide { margin: 0; padding: 4px 6px; }
progress { inline-size: 64px; block-size: 6px; accent-color: var(--_accent); }

.message { display: grid; grid-template-columns: 32px minmax(0, 1fr); column-gap: 10px; }
.avatar { inline-size: 32px; block-size: 32px; border-radius: 50%; display: grid; place-items: center; font-size: 13px; font-weight: 600; overflow: hidden; object-fit: cover; color: light-dark(#ffffff, #10131a); background: light-dark(hsl(var(--hue) 45% 42%), hsl(var(--hue) 45% 72%)); user-select: none; }
.avatar > * { max-inline-size: 100%; max-block-size: 100%; }
.who { font-weight: 600; overflow-wrap: anywhere; }
.badge { font-size: .8em; border: 1px solid var(--_border); border-radius: 99px; padding: 0 7px; color: var(--_muted); }
time { color: var(--_muted); font-size: .867em; }
/* The text has its own direction, and stands on the side where the page has it. */
.body { white-space: pre-wrap; overflow-wrap: anywhere; text-align: -webkit-match-parent; text-align: match-parent; }
/* The text breaks by itself where it is markup too. */
.body > * + *, .body li > * + *, .body blockquote > * + * { margin-block-start: .5em; }
.body ul, .body ol { display: block; padding-inline-start: 1.6em; }
.body ul { list-style: disc; }
.body ol { list-style: decimal; }
.body li + li { margin-block-start: .15em; }
.body blockquote { margin-inline: 0; border-inline-start: 3px solid var(--_border); padding-inline-start: 10px; color: var(--_muted); }
.body code { font-family: ui-monospace, monospace; font-size: .92em; background: var(--_surface); border-radius: 4px; padding: 1px 4px; }
.body pre { margin-block-end: 0; background: var(--_surface); border-radius: calc(var(--_radius) / 2); padding: 8px 10px; overflow-x: auto; }
.body pre code { background: none; padding: 0; }
.log .message:is(:hover, :focus-within, .named) .body :is(pre, :not(pre) > code) { background: color-mix(in srgb, var(--_fg) 8%, transparent); }
.flux-mention { color: var(--_accent); font-weight: 600; }
.flux-spoiler { border-radius: 3px; background: color-mix(in srgb, var(--_fg) 12%, transparent); }
.flux-spoiler:not(:focus, :hover) { background: var(--_muted); cursor: pointer; }
.flux-spoiler:not(:focus, :hover) > * { opacity: 0; }
.flux-emoji { inline-size: auto; block-size: 1.4em; vertical-align: -.3em; }
.flux-image { display: block; max-inline-size: 100%; max-block-size: 300px; border-radius: var(--_radius); }
.previews { display: grid; gap: 6px; margin-block: 6px; }
.preview { display: flex; justify-content: space-between; gap: 12px; max-inline-size: 460px; border: 1px solid var(--_border); border-inline-start-width: 3px; border-radius: calc(var(--_radius) / 2); padding: 8px 12px; color: inherit; text-decoration: none; background: var(--_bg); }
.preview:hover .title { text-decoration: underline; }
.preview .about { display: grid; align-content: start; min-inline-size: 0; overflow-wrap: anywhere; }
.preview .title { font-weight: 600; color: var(--_accent); }
.preview .title, .preview .more { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.preview img { flex: none; inline-size: 72px; block-size: 72px; object-fit: cover; border-radius: 4px; }
.poll { display: grid; gap: 6px; max-inline-size: 460px; margin-block: 6px; }
.option { display: flex; align-items: center; gap: 8px; text-align: start; min-block-size: 36px; padding: 6px 10px; overflow-wrap: anywhere; border: 1px solid var(--_border); border-radius: calc(var(--_radius) / 2); background: linear-gradient(to right, color-mix(in srgb, var(--_accent) 16%, var(--_bg)) var(--share), var(--_bg) var(--share)); }
.option:dir(rtl) { background: linear-gradient(to left, color-mix(in srgb, var(--_accent) 16%, var(--_bg)) var(--share), var(--_bg) var(--share)); }
.option:disabled { opacity: 1; }
.option[aria-pressed='true'] { border-color: var(--_accent); }
.option .grow { min-inline-size: 0; }
.option .n { font-size: .867em; color: var(--_fg); font-variant-numeric: tabular-nums; }
.mark { flex: none; display: grid; place-items: center; inline-size: 18px; block-size: 18px; font-size: 12px; line-height: 1; border: 1.5px solid var(--_muted); border-radius: 50%; }
.many .mark { border-radius: 4px; }
[aria-pressed='true'] > .mark { background: var(--_accent); border-color: var(--_accent); color: var(--_on-accent); }
.picker { display: grid; grid-template-columns: repeat(auto-fill, 34px); gap: 2px; max-block-size: 180px; overflow-y: auto; padding: 4px; border: 1px solid var(--_border); border-radius: var(--_radius); background: var(--_bg); }
.foot .picker, .acts .picker { flex-basis: 100%; }
.picker button { inline-size: 34px; block-size: 34px; padding: 0; font-size: 20px; line-height: 1; }
.picker button:hover { background: var(--_surface); }
.picker .flux-emoji { block-size: 22px; max-inline-size: 28px; object-fit: contain; vertical-align: middle; }
.asking, .picking, .lacks { padding: 4px 6px; }
.new-poll { display: grid; gap: 6px; }
.new-poll input[type='text'], .new-poll select { font: inherit; color: inherit; background: var(--_bg); border: 1px solid var(--_border); border-radius: calc(var(--_radius) / 2); padding: 5px 8px; min-inline-size: 0; }
.composer .new-poll .row { justify-content: flex-start; gap: 6px 12px; }
.new-poll label { display: inline-flex; align-items: center; gap: 5px; }
.pending { color: var(--_muted); }
.pending .avatar, .pending .files { opacity: .6; }
.state { color: var(--_muted); font-size: .867em; font-style: italic; }
.chip { border: 1px solid var(--_border); border-radius: 99px; padding: 0 9px; min-block-size: 26px; font-size: .867em; font-variant-numeric: tabular-nums; }
.chip[aria-pressed='true'] { border-color: var(--_accent); background: color-mix(in srgb, var(--_accent) 14%, transparent); }
/* It is as wide as the line of reactions at most, so that it never makes a chat scroll sideways. */
.acts, .comments .foot { position: relative; }
.tip { position: absolute; inset-block-end: calc(100% + 4px); inset-inline-start: 0; z-index: 1; max-inline-size: 100%; padding: 4px 10px; border-radius: calc(var(--_radius) / 2); background: var(--_fg); color: var(--_bg); font-size: .867em; overflow-wrap: anywhere; pointer-events: none; }
.files { display: flex; flex-wrap: wrap; gap: 8px; margin-block: 6px; }
.files a:has(img) { display: block; max-inline-size: 100%; }
.files img { display: block; max-inline-size: 100%; block-size: auto; border-radius: var(--_radius); background: var(--_surface); }
.file { display: inline-flex; gap: 8px; align-items: center; border: 1px solid var(--_border); border-radius: var(--_radius); padding: 6px 12px; max-inline-size: 100%; text-decoration: none; }
.center { text-align: center; padding: 20px 8px; }

.comments { display: grid; gap: calc(var(--_gap) * 1.4); padding: var(--flux-padding, 4px); }
.comments h2 { font-size: 1.15em; margin: 0; }
.comments select { background: var(--_bg); border: 1px solid var(--_border); border-radius: calc(var(--_radius) / 2); padding: 4px 6px; }
/* It takes no room, so that nothing moves when it comes. */
.fresh { position: sticky; inset-block-start: var(--flux-top, 8px); block-size: 0; z-index: 1; text-align: center; }
.fresh button { background: var(--_accent); color: var(--_on-accent); border-radius: 99px; padding: 4px 14px; font-weight: 600; font-size: .867em; box-shadow: 0 2px 8px rgb(0 0 0 / .25); }
.comments .link.more { color: var(--_accent); }
.comments ol { display: grid; gap: calc(var(--_gap) * 1.4); }
.comments .replies { margin-block-start: var(--_gap); display: grid; gap: var(--_gap); }
.message > :not(.avatar) { min-inline-size: 0; }
.comments .link { padding-inline: 4px; }
.comments .foot { margin-inline-start: -4px; margin-block-start: 2px; }
.comments .foot .chip { margin-inline-start: 4px; }

.chat { display: flex; flex-direction: column; block-size: var(--flux-height, 30rem); border: 1px solid var(--_border); border-radius: var(--_radius); overflow: hidden; }
.chat .head { padding: 8px 14px; border-block-end: 1px solid var(--_border); font-weight: 600; }
.pins { border-block-end: 1px solid var(--_border); background: var(--_surface); padding: 6px 14px; font-size: .92em; max-block-size: 40%; overflow-y: auto; }
.pins summary { cursor: pointer; font-weight: 600; }
.pins li { display: flex; align-items: center; gap: 8px; }
.pins .quote { flex: 1; color: inherit; }
.around { border-block-end: 1px solid var(--_border); background: var(--_surface); padding: 6px 14px; font-size: .92em; }
.stage { position: relative; flex: 1; min-block-size: 0; display: flex; }
.log { flex: 1; overflow-y: auto; overflow-anchor: none; overscroll-behavior: contain; padding: 10px 14px; }
.log:focus-visible { outline-offset: -3px; }
.log .message { margin-inline: -14px; padding: 6px 14px 2px; position: relative; }
.log .message.more { padding-block-start: 0; }
.log .message:hover, .log .message:focus-within { background: var(--_surface); }
.log .message.named { background: var(--_mark); box-shadow: inset 3px 0 var(--_accent); }
.log .message.named:dir(rtl) { box-shadow: inset -3px 0 var(--_accent); }
.dots { position: absolute; inset-block-start: 2px; inset-inline-end: 8px; opacity: .55; color: var(--_muted); }
.message:hover > .dots, .dots:focus-visible, .dots[aria-expanded='true'] { opacity: 1; }
.log .text { padding-inline-end: 34px; }
.members { border-block-end: 1px solid var(--_border); background: var(--_surface); padding: 8px 14px; max-block-size: 45%; overflow-y: auto; }
.members ul { display: grid; gap: 6px; margin-block-end: 6px; }
.members .avatar { inline-size: 24px; block-size: 24px; font-size: 11px; }
/* So that their texts are in line with what is above. */
.members .link { margin-inline: -8px; }
.members .link + .link { margin-inline-start: 0; }
.members .small + .link { margin-inline-start: 0; }
#shut { margin: auto; text-align: center; }
.directs { border: 1px solid var(--_border); border-radius: var(--_radius); overflow: hidden; }
.directs .head { padding: 8px 14px; border-block-end: 1px solid var(--_border); font-weight: 600; }
.directs .back { display: inline-flex; align-items: center; gap: 4px; }
.directs .back svg { inline-size: 18px; block-size: 18px; }
.directs .back:dir(rtl) svg { transform: scaleX(-1); }
.directs > :is(.notice, .error) { margin: 10px; }
.directs flux-chat::part(chat) { border: 0; border-radius: 0; }
.direct { display: flex; align-items: center; gap: 10px; inline-size: 100%; padding: 8px 14px; text-align: start; }
.direct:hover, .direct[aria-current] { background: var(--_surface); }
.direct .name { max-inline-size: none; min-inline-size: 0; }
.count { background: var(--_accent); color: var(--_on-accent); border-radius: 99px; padding: 0 7px; font-size: .8em; font-weight: 600; font-variant-numeric: tabular-nums; }
.rule { display: flex; align-items: center; gap: 10px; color: var(--_muted); font-size: .8em; margin-block: 8px; }
.rule::before, .rule::after { content: ''; flex: 1; border-block-start: 1px solid var(--_border); }
.rule.new { color: var(--_danger); font-weight: 600; }
.rule.new::before, .rule.new::after { border-color: currentcolor; }
.jump { position: absolute; inset-block-end: 10px; inset-inline-start: 50%; translate: -50% 0; background: var(--_accent); color: var(--_on-accent); border-radius: 99px; padding: 4px 14px; font-weight: 600; font-size: .867em; box-shadow: 0 2px 8px rgb(0 0 0 / .25); }
.jump:dir(rtl) { translate: 50% 0; }
.present { display: flex; flex-wrap: wrap; gap: 4px 10px; margin: 0; padding: 6px 14px; border-block-end: 1px solid var(--_border); list-style: none; font-size: .867em; }
.person { display: flex; align-items: center; gap: 5px; min-inline-size: 0; }
.person .avatar { flex: none; inline-size: 20px; block-size: 20px; font-size: 10px; }
.person > span:last-child { max-inline-size: 10em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.typing { min-block-size: 1.6em; padding-inline: 14px; color: var(--_muted); font-size: .867em; }
.chat .foot { padding: 0 10px 10px; }
.composer.compact { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: end; column-gap: 4px; padding: 5px; }
.compact > .wide { grid-column: 1 / -1; }
.compact textarea { grid-column: 2; }
.tools { display: flex; grid-column: 1; grid-row: 2; }
.compact > .primary { grid-column: 3; grid-row: 2; }
.compact > textarea { grid-row: 2; }
.compact > .above { grid-row: 1; }
.answer { display: flex; align-items: center; gap: 6px; padding-inline-start: 6px; }
.answer .quote { flex: 1; }
.search { display: flex; gap: 6px; padding: 8px 14px; border-block-end: 1px solid var(--_border); }
.search input { flex: 1; min-inline-size: 0; font: inherit; color: inherit; background: none; border: 1px solid var(--_border); border-radius: calc(var(--_radius) / 2); padding: 4px 8px; }
.found { flex: 1; overflow-y: auto; padding: 6px; }
.found li button { inline-size: 100%; text-align: start; padding: 6px 8px; }
.found li button:hover { background: var(--_surface); }
mark { background: var(--_mark); color: inherit; box-shadow: inset 0 -2px var(--_accent); }
.acts { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin-block: 4px; }
.flash { outline: 2px solid var(--_accent); outline-offset: -2px; }

/* Browsers from before 2024. */
@supports not (color: light-dark(#000, #fff)) {
	.avatar { color: #ffffff; background: hsl(var(--hue), 45%, 42%); }
}
@media (prefers-reduced-motion: no-preference) {
	button, .dots { transition: opacity .12s, background-color .12s; }
}
`;

/** Has shadow roots share one sheet of `text`. What the function returns goes into the root. */
export function dresser(text: string): (root: ShadowRoot) => Node[] {
	let sheet: CSSStyleSheet | null | undefined;
	return (root) => {
		if (sheet === undefined) {
			try {
				sheet = new CSSStyleSheet();
				sheet.replaceSync(text);
			} catch {
				sheet = null;
			}
		}
		// A sheet of its own needs no exception in the page's Content-Security-Policy.
		if (sheet && 'adoptedStyleSheets' in root) {
			root.adoptedStyleSheets = [sheet];
			return [];
		}
		const style = document.createElement('style');
		style.textContent = text;
		return [style];
	};
}
