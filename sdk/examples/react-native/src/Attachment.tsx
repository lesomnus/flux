import { type FileInfo, useFileUrl } from '@lesomnus/flux-react-native';
import { Image, Linking, Text } from 'react-native';
import { styles } from './ui';

// What the server serves to be shown; the rest is a download.
const picture = /^image\/(png|jpeg|gif|webp)$/;
const MAX = 240;

export function Attachment({ room, file }: { room: string; file: FileInfo }) {
	// The url of a file ends within the hour on a board without public reads: onError gets another.
	const { url, onError, failed } = useFileUrl(room, file);
	if (!url || failed) return <Text style={styles.note}>{file.name} (not available)</Text>;
	if (!picture.test(file.type)) {
		return (
			<Text accessibilityRole="link" style={{ textDecorationLine: 'underline' }} onPress={() => void Linking.openURL(url).catch(onError)}>
				{file.name}
			</Text>
		);
	}
	// The size is known before the picture is there, so nothing jumps.
	const { width, height } = file.width && file.height ? file : { width: 4, height: 3 };
	const scale = MAX / Math.max(width!, height!);
	return (
		<Image
			accessibilityLabel={file.name}
			source={{ uri: url }}
			onError={onError}
			style={[styles.image, { width: width! * scale, height: height! * scale }]}
		/>
	);
}
