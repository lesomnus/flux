import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';

/**
 * Tells the site's server where to send push messages for whoever is signed in. flux
 * has no part in it: see server/push.ts. Call it from a button, when somebody asks for it.
 */
export async function registerForPush(site: string, signIn: string): Promise<boolean> {
	const { granted } = await Notifications.requestPermissionsAsync();
	if (!granted) return false;
	const projectId = Constants.expoConfig?.extra?.eas?.projectId as string | undefined;
	const { data: token } = await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : {});
	const res = await fetch(`${site}/devices`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${signIn}` },
		body: JSON.stringify({ token }),
	});
	return res.ok;
}

export const setBadge = (n: number): void => void Notifications.setBadgeCountAsync(n).catch(() => {});
