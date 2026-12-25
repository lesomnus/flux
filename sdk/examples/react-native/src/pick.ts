import { deviceFile, type LocalFile } from '@lesomnus/flux-react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';

export async function pickImages(): Promise<LocalFile[]> {
	const { assets } = await ImagePicker.launchImageLibraryAsync({
		mediaTypes: ['images'],
		allowsMultipleSelection: true,
		// Android and browsers show no HEIC, which is what an iPhone has.
		preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
	});
	return Promise.all((assets ?? []).map((a) => deviceFile(a)));
}

export async function pickDocuments(): Promise<LocalFile[]> {
	const { assets } = await DocumentPicker.getDocumentAsync({ multiple: true });
	return Promise.all((assets ?? []).map((a) => deviceFile(a)));
}
