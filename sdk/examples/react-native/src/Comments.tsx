import { Markup, type Message, useCommentList, useMessages, useRoom, useSend, useSession, type Writer } from '@lesomnus/flux-react-native';
import { useCallback, useState } from 'react';
import { FlatList, Text, TextInput, View } from 'react-native';
import { Button, closedNote, explain, nameOf, styles, useNames } from './ui';

export function Comments({ room }: { room: string }) {
	const { listProps, loading, error, refresh } = useCommentList(room, { order: 'new', limit: 20 });
	useSession(); // tells which comments are the visitor's
	const state = useRoom(room);
	const note = closedNote(state);
	const writer = useSend(room);
	const { canReact } = state;
	const format = state.content?.format;
	const who = useNames(listProps.data);
	const canWrite = note === null;

	const renderItem = useCallback(
		({ item }: { item: Message }) => <Comment room={room} message={item} format={format} who={who} writer={writer} canWrite={canWrite} canReact={canReact} />,
		[room, format, who, writer, canWrite, canReact],
	);
	return (
		<View style={styles.screen}>
			{note ? <Text style={[styles.item, styles.note]}>{note}</Text> : <Form label="Comment" onSend={(body) => void writer.send(body)} />}
			{writer.error && <Text style={styles.error}>{explain(writer.error)}</Text>}
			{error && (
				<View style={styles.row}>
					<Text style={styles.error}>{explain(error)}</Text>
					<Button title="Try again" onPress={() => void refresh()} />
				</View>
			)}
			<FlatList
				{...listProps}
				renderItem={renderItem}
				ListEmptyComponent={<Text style={styles.item}>{loading ? 'Loading…' : 'No comments yet.'}</Text>}
			/>
		</View>
	);
}

interface CommentProps {
	room: string;
	message: Message;
	format: 'plain' | 'markdown' | undefined;
	who: (id: string) => string | undefined;
	writer: Writer;
	canWrite: boolean;
	canReact: boolean;
}

function Comment({ room, message: m, format, who, writer, canWrite, canReact }: CommentProps) {
	const [open, setOpen] = useState(false);
	return (
		<View style={[styles.item, m.status !== 'sent' && styles.faded]}>
			<Text style={styles.name}>{nameOf(m.sender)}</Text>
			{m.redacted ? (
				<Text style={styles.note}>{m.status === 'rejected' ? 'not let through' : 'removed'}</Text>
			) : m.hidden && !m.mine ? (
				<Text style={styles.note}>hidden until it is looked at</Text>
			) : (
				<Markup body={m.body} format={format} name={who} style={styles.body} />
			)}
			<View style={styles.row}>
				{m.status === 'pending' && <Text style={styles.note}>sending…</Text>}
				{m.status === 'failed' && (
					<>
						<Button title="Retry" onPress={() => void writer.retry(m.id)} />
						<Button title="Discard" onPress={() => writer.discard(m.id)} />
					</>
				)}
				{m.status === 'held' && (
					<>
						<Text style={styles.note}>waiting for review</Text>
						<Button title="Withdraw" onPress={() => void writer.redact(m)} />
					</>
				)}
				{m.status === 'rejected' && <Button title="Dismiss" onPress={() => writer.discard(m.id)} />}
				{m.status === 'sent' && (
					<>
						{!m.redacted && (
							<Button
								title={`👍 ${m.reactions['👍'] ?? 0}`}
								on={m.myReactions.includes('👍')}
								disabled={!canReact}
								onPress={() => void writer.toggleReaction(m, '👍')}
							/>
						)}
						{m.thread === null && <Button title={`${m.replyCount} replies`} onPress={() => setOpen(!open)} />}
						{m.mine && !m.redacted && <Button title="Delete" onPress={() => void writer.redact(m)} />}
					</>
				)}
			</View>
			{open && <Replies root={m.id} room={room} format={format} who={who} writer={writer} canWrite={canWrite} canReact={canReact} />}
		</View>
	);
}

function Replies({ root, ...rest }: Omit<CommentProps, 'message'> & { root: string }) {
	const { room, writer, canWrite } = rest;
	const { messages, hasMore, loadMore } = useMessages(room, { order: 'old', thread: root, limit: 20 });
	const here = useNames(messages);
	return (
		<View>
			{messages.map((m) => (
				<Comment key={m.id} message={m} {...rest} who={(id) => here(id) ?? rest.who(id)} />
			))}
			{hasMore && <Button title="Show more" onPress={() => void loadMore()} />}
			{canWrite && <Form label="Reply" onSend={(body) => void writer.send({ body, thread: root })} />}
		</View>
	);
}

function Form({ label, onSend }: { label: string; onSend: (body: string) => void }) {
	const [body, setBody] = useState('');
	const send = () => {
		if (!body.trim()) return;
		onSend(body);
		setBody('');
	};
	return (
		<View style={styles.row}>
			<TextInput style={styles.input} accessibilityLabel={label} multiline value={body} onChangeText={setBody} />
			<Button title="Post" label={`Post ${label.toLowerCase()}`} onPress={send} />
		</View>
	);
}
