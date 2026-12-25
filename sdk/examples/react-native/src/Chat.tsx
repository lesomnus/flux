import {
	type LocalFile,
	Markup,
	type Message,
	type Participant,
	useChatList,
	useFluxAppState,
	useReport,
	useRoom,
	useSend,
	useSession,
	useTyping,
	useUpload,
	type Writer,
} from '@lesomnus/flux-react-native';
import { memo, useCallback, useMemo, useState } from 'react';
import { FlatList, Text, TextInput, View } from 'react-native';
import { Attachment } from './Attachment';
import { Poll } from './Poll';
import { Button, closedNote, explain, nameOf, styles, useNames } from './ui';

export interface ChatProps {
	room: string;
	/** What to attach files with, by the name of the button. */
	pickers: Record<string, () => Promise<LocalFile[]>>;
}

export function Chat({ room, pickers }: ChatProps) {
	const { listProps, messages, status, error, loadingMore, atNewest, waiting, scrollToNewest } = useChatList(room);
	const { online, connection } = useFluxAppState();
	const { participant } = useSession();
	const writer = useSend(room);
	const { report, reported } = useReport(room);
	const me = participant?.id;
	const { content } = useRoom(room);
	const who = useNames(messages);
	const { toggleReaction, retry, discard, redact } = writer;

	// The rows get only what stays the same, so that `memo` keeps them still.
	const renderItem = useCallback(
		({ item }: { item: Message }) => (
			<Row
				room={room}
				message={item}
				format={content?.format}
				who={who}
				named={me !== undefined && item.mentions.includes(me)}
				reported={reported.has(item.id)}
				report={report}
				toggleReaction={toggleReaction}
				retry={retry}
				discard={discard}
				redact={redact}
			/>
		),
		[room, content?.format, who, me, report, reported, toggleReaction, retry, discard, redact],
	);

	return (
		<View style={styles.screen}>
			{!online ? (
				<Text style={styles.error}>You are offline.</Text>
			) : (
				connection.status === 'waiting' && <Text style={styles.error}>Connecting…</Text>
			)}
			{status === 'error' && <Text style={styles.error}>{error && explain(error)}</Text>}
			<FlatList
				{...listProps}
				renderItem={renderItem}
				ListEmptyComponent={status === 'live' ? <Text style={styles.item}>Say something first.</Text> : undefined}
				ListFooterComponent={loadingMore ? <Text style={styles.item}>Loading…</Text> : undefined}
			/>
			{!atNewest && (
				<View style={styles.row}>
					<Button title={waiting > 0 ? `${waiting} new ↓` : '↓'} label="Newest messages" onPress={scrollToNewest} />
				</View>
			)}
			<Composer room={room} messages={messages} pickers={pickers} writer={writer} />
		</View>
	);
}

function Composer({ room, messages, pickers, writer }: ChatProps & { messages: readonly Message[]; writer: Writer }) {
	const note = closedNote(useRoom(room));
	const { typing, setTyping } = useTyping(room);
	const files = useUpload(room);
	const [body, setBody] = useState('');
	const [problem, setProblem] = useState('');

	// Whoever wrote here can be named: "@anna hello".
	const people = useMemo(
		() => [...new Map(messages.flatMap((m) => (m.sender?.name && !m.mine ? [[m.sender.id, m.sender] as const] : []))).values()],
		[messages],
	);
	const start = /(?:^|\s)@(\S*)$/.exec(body)?.[1]?.toLowerCase();
	const suggested = start === undefined ? [] : people.filter((p) => p.name.toLowerCase().startsWith(start)).slice(0, 5);
	const name = (p: Participant) => setBody(body.replace(/@\S*$/, `@${p.name} `));

	if (note) return <Text style={[styles.item, styles.note]}>{note}</Text>;

	const send = () => {
		if (!body.trim() && files.uploads.length === 0) return;
		const mentions = people.filter((p) => body.includes(`@${p.name}`)).map((p) => p.id);
		void writer.send({ body, mentions, files: files.take() });
		setBody('');
	};
	const pick = async (from: () => Promise<LocalFile[]>) => {
		setProblem('');
		try {
			files.add(await from());
		} catch (e) {
			setProblem(e instanceof Error ? e.message : String(e));
		}
	};

	return (
		<View>
			{typing.length > 0 && <Text style={[styles.item, styles.note]}>{typing.map(nameOf).join(', ')} typing…</Text>}
			{writer.error && <Text style={styles.error}>{explain(writer.error)}</Text>}
			{files.error && <Text style={styles.error}>{files.error.message}</Text>}
			{problem !== '' && <Text style={styles.error}>{problem}</Text>}
			{files.uploads.map(({ key, file, status, progress, error }) => (
				<View key={key} style={styles.row}>
					<Text>
						{file.name} {status === 'uploading' ? `${Math.round(progress * 100)}%` : status === 'failed' ? error && explain(error) : '✓'}
					</Text>
					{status === 'failed' && error?.retryable && <Button title="Retry" onPress={() => files.retry(key)} />}
					<Button title="✕" label={`Remove ${file.name}`} onPress={() => files.remove(key)} />
				</View>
			))}
			{suggested.length > 0 && (
				<View style={styles.row}>
					{suggested.map((p) => (
						<Button key={p.id} title={`@${p.name}`} onPress={() => name(p)} />
					))}
				</View>
			)}
			<View style={styles.row}>
				{files.limits && Object.entries(pickers).map(([title, from]) => <Button key={title} title={title} onPress={() => void pick(from)} />)}
				<TextInput
					style={styles.input}
					accessibilityLabel="Message"
					multiline
					value={body}
					onChangeText={(text) => {
						setBody(text);
						setTyping(text !== '');
					}}
				/>
				<Button title="Send" onPress={send} />
			</View>
		</View>
	);
}

type RowProps = {
	room: string;
	message: Message;
	format: 'plain' | 'markdown' | undefined;
	who: (id: string) => string | undefined;
	named: boolean;
	reported: boolean;
	report: (m: Message) => void;
} & Pick<Writer, 'toggleReaction' | 'retry' | 'discard' | 'redact'>;

const Row = memo(function Row({ room, message: m, format, who, named, reported, report, toggleReaction, retry, discard, redact }: RowProps) {
	return (
		<View style={[styles.item, named && styles.mentioned, m.status !== 'sent' && styles.faded]}>
			<Text style={styles.name}>{m.mine ? 'me' : nameOf(m.sender)}</Text>
			{m.redacted ? (
				<Text style={styles.note}>{m.status === 'rejected' ? 'not let through' : 'removed'}</Text>
			) : m.hidden && !m.mine ? (
				<Text style={styles.note}>hidden until it is looked at</Text>
			) : (
				m.body !== '' && (
					<>
						<Markup body={m.body} format={format} name={who} style={styles.body} />
						{m.edited && <Text style={styles.note}>(edited)</Text>}
					</>
				)
			)}
			{m.poll && <Poll room={room} message={m} />}
			{m.files.map((f) => (
				<Attachment key={f.id} room={room} file={f} />
			))}
			<View style={styles.row}>
				{m.status === 'pending' && m.files.length > 0 && <Button title="Cancel" onPress={() => discard(m.id)} />}
				{m.status === 'failed' && (
					<>
						<Text style={styles.note}>{m.error && explain(m.error)}</Text>
						<Button title="Retry" onPress={() => void retry(m.id)} />
						<Button title="Discard" onPress={() => discard(m.id)} />
					</>
				)}
				{m.status === 'held' && (
					<>
						<Text style={styles.note}>waiting for review</Text>
						<Button title="Withdraw" onPress={() => void redact(m)} />
					</>
				)}
				{m.status === 'rejected' && <Button title="Dismiss" onPress={() => discard(m.id)} />}
				{m.status === 'sent' && !m.redacted && (
					<>
						<Button
							title={`👍 ${m.reactions['👍'] ?? 0}`}
							on={m.myReactions.includes('👍')}
							onPress={() => void toggleReaction(m, '👍')}
						/>
						{m.mine && <Button title="Delete" onPress={() => void redact(m)} />}
						{!m.mine && !m.hidden && (
							<Button title={reported ? 'Reported' : 'Report'} disabled={reported} onPress={() => report(m)} />
						)}
					</>
				)}
			</View>
		</View>
	);
});
