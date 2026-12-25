import { createNativeFlux } from '@lesomnus/flux-react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import { getRandomValues } from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';

// `npm run fake` in sdk/ starts a server for it. A phone needs the address of the
// machine it runs on, and the Android emulator calls that 10.0.2.2.
const url = process.env.EXPO_PUBLIC_FLUX_URL ?? 'http://localhost:8080';

const client = (board: string) =>
	createNativeFlux({
		url,
		board,
		storage: AsyncStorage,
		secureStorage: SecureStore,
		random: getRandomValues,
		netInfo: NetInfo,
		// For people who are signed in to the app: a token that its server signs.
		// userToken: () => fetchTokenFromYourServer(),
	});

export const chat = client('demo');
export const comments = client('comments');
