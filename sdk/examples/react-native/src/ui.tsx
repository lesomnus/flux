import { type FluxError, isErased, type Message, type Participant, type RoomSnapshot } from '@lesomnus/flux-react-native';
import { useMemo } from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';

export const styles = StyleSheet.create({
	screen: { flex: 1, backgroundColor: 'white' },
	row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 4 },
	item: { paddingHorizontal: 12, paddingVertical: 6 },
	mentioned: { backgroundColor: '#fff8d6' },
	faded: { opacity: 0.5 },
	name: { fontWeight: '600' },
	body: { fontSize: 16 },
	note: { color: '#666', fontStyle: 'italic' },
	error: { color: '#b00020', paddingHorizontal: 12 },
	button: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: '#eee' },
	on: { backgroundColor: '#cfe3ff' },
	input: { flex: 1, minWidth: 160, borderWidth: 1, borderColor: '#ccc', borderRadius: 8, padding: 8, fontSize: 16 },
	option: { alignSelf: 'stretch', marginVertical: 2 },
	image: { borderRadius: 8, backgroundColor: '#eee' },
});

interface ButtonProps {
	title: string;
	onPress: () => void;
	label?: string;
	on?: boolean;
	disabled?: boolean;
}

export function Button({ title, label, on = false, disabled = false, onPress }: ButtonProps) {
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={label ?? title}
			accessibilityState={{ selected: on, disabled }}
			disabled={disabled}
			onPress={onPress}
			style={[styles.button, on && styles.on, disabled && styles.faded]}
		>
			<Text>{title}</Text>
		</Pressable>
	);
}

/** The site gives its own messages any name, so what is no person says so. */
export const nameOf = (p: Participant | null): string =>
	isErased(p) ? 'someone who left' : `${p?.name || 'someone'}${p?.kind === 'system' ? ' (automated)' : ''}`;

/** The names of who wrote `messages`, for mentions. The same function until there is another name, so that rows keep still. */
export function useNames(messages: readonly Message[]): (id: string) => string | undefined {
	const known = JSON.stringify([...new Map(messages.flatMap((m) => (m.sender?.name ? [[m.sender.id, m.sender.name] as const] : [])))]);
	return useMemo(() => {
		const names = new Map<string, string>(JSON.parse(known));
		return (id) => names.get(id);
	}, [known]);
}

/** Why something was refused, in the app's own words. */
export function explain({ code, reason, message }: FluxError): string {
	if (code === 'network') return 'No connection.';
	switch (reason) {
		case 'blocked_word':
			return 'Please say it in other words.';
		case 'too_many_links':
			return 'That has too many links.';
		case 'repeated':
			return 'You have said that already.';
		case 'file_type':
			return 'Files of this kind are not taken.';
		case 'file_size':
			return 'The file is too large.';
		default:
			return message;
	}
}

/** Why there is no form, or null when there should be one. */
export function closedNote({ info, canWrite, closed, restriction }: RoomSnapshot): string | null {
	if (info === null || canWrite) return null; // it is not known before
	if (closed) return 'This is closed.';
	if (!restriction) return 'You can read here, but not write.';
	if (restriction.code === 'restricted') return 'Nobody can write here for now.';
	return `You are ${restriction.code}${restriction.until ? ` until ${new Date(restriction.until).toLocaleString()}` : ''}.`;
}
