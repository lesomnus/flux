import { type Message, usePoll } from '@lesomnus/flux-react-native';
import { Text, View } from 'react-native';
import { Button, explain, styles } from './ui';

/** The options of a poll, to press. Pressing one's own again takes the vote back. */
export function Poll({ room, message }: { room: string; message: Message }) {
	const { poll, myVote, canVote, voting, vote, unvote, close, error } = usePoll(room, message);
	if (!poll) return null;
	const mine = myVote?.options ?? [];
	const press = (option: number) => {
		const on = mine.includes(option);
		const next = poll.multiple ? (on ? mine.filter((o) => o !== option) : [...mine, option]) : on ? [] : [option];
		void (next.length > 0 ? vote(next) : unvote());
	};
	return (
		<View>
			{poll.options.map((text, i) => (
				<View key={text} style={styles.option}>
					<Button
						title={poll.votes ? `${text} (${poll.votes[i]})` : text}
						on={mine.includes(i)}
						disabled={!canVote || voting}
						onPress={() => press(i)}
					/>
				</View>
			))}
			<Text style={styles.note}>
				{poll.voters} voted{poll.closed ? ', closed' : ''}
			</Text>
			{message.mine && canVote && <Button title="Close the poll" onPress={() => void close()} />}
			{error && <Text style={styles.error}>{explain(error)}</Text>}
		</View>
	);
}
