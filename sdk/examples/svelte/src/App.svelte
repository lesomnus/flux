<script>
	import '@lesomnus/flux-elements';

	let { url, board, posts, getToken } = $props();
	let picked = $state();
	let post = $derived(picked ?? posts[0]);
	let live = $state(true);
	let count = $state(0);
	let last = $state('');
	const strings = { noComments: 'Be the first.' };
</script>

<nav>
	{#each posts as p (p)}
		<button onclick={() => (picked = p)}>{p}</button>
	{/each}
	<label><input type="checkbox" bind:checked={live} /> live</label>
</nav>
<p>{count} so far. {last}</p>
<!-- What the element has as a property is set as one: userToken, strings, live. -->
<flux-comments
	{url}
	{board}
	room={post}
	{live}
	userToken={getToken}
	{strings}
	sort="old"
	onflux-count={(e) => (count = e.detail.count)}
	onflux-message={(e) => (last = e.detail.event.body)}
></flux-comments>
<flux-count {url} {board} room={post} plain></flux-count>
