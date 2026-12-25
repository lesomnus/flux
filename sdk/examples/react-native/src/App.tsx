import { FluxProvider, useUnreadBadge } from '@lesomnus/flux-react-native';
import { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Platform, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { Chat } from './Chat';
import { Comments } from './Comments';
import { chat, comments } from './flux';
import { pickDocuments, pickImages } from './pick';
import { setBadge } from './push';
import { Button, styles } from './ui';

export function App() {
	const [tab, setTab] = useState<'chat' | 'comments'>('chat');
	return (
		<SafeAreaProvider>
			<SafeAreaView style={styles.screen}>
				<KeyboardAvoidingView style={styles.screen} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
					<View style={styles.row}>
						<Button title="Chat" on={tab === 'chat'} onPress={() => setTab('chat')} />
						<Button title="Comments" on={tab === 'comments'} onPress={() => setTab('comments')} />
					</View>
					<FluxProvider flux={chat}>
						<Badge />
						{tab === 'chat' && <Chat room="lobby" pickers={{ Photo: pickImages, File: pickDocuments }} />}
					</FluxProvider>
					{tab === 'comments' && (
						<FluxProvider flux={comments}>
							<Comments room="post-1" />
						</FluxProvider>
					)}
				</KeyboardAvoidingView>
			</SafeAreaView>
		</SafeAreaProvider>
	);
}

/** The number on the app's icon. */
function Badge() {
	const count = useUnreadBadge();
	useEffect(() => {
		if (count !== null) setBadge(count);
	}, [count]);
	return null;
}
