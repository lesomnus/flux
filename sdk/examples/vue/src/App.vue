<script setup>
import '@lesomnus/flux-elements';
import { ref } from 'vue';

const props = defineProps({ url: String, board: String, posts: Array, getToken: Function });
const post = ref(props.posts[0]);
const live = ref(true);
const count = ref(0);
const last = ref('');
const strings = { noComments: 'Be the first.' };
</script>

<template>
	<nav>
		<button v-for="p in posts" :key="p" @click="post = p">{{ p }}</button>
		<label><input v-model="live" type="checkbox" /> live</label>
	</nav>
	<p>{{ count }} so far. {{ last }}</p>
	<!-- What the element has as a property is set as one: userToken, strings, live. -->
	<flux-comments
		:url="url"
		:board="board"
		:room="post"
		:live="live"
		:userToken="getToken"
		:strings="strings"
		sort="old"
		@flux-count="count = $event.detail.count"
		@flux-message="last = $event.detail.event.body"
	/>
	<flux-count :url="url" :board="board" :room="post" plain />
</template>
