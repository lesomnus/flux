import { useMemo } from 'react';
import type { Interceptor, Transport } from '@connectrpc/connect';
import { createAdmin } from './api/admin.ts';
import { controlTransport, createControl, dateOf } from './api/control.ts';
import { Failure, failure } from './api/failure.ts';
import { fixed, passes } from './api/pass.ts';
import { Console } from './app.tsx';
import { abilities, type App, AppProvider, type Info } from './context.tsx';
import { useLoad } from './load.ts';
import { Button, Loading, Problem } from './ui/index.tsx';

const signedInKey = 'flux.console.signing-in';

/** Goes to sign in and comes back to this page. */
export function signIn() {
	try {
		sessionStorage.setItem(signedInKey, String(Date.now()));
	} catch {
		// Only what tells a sign-in that does not hold from one that does.
	}
	const next = window.location.pathname + window.location.search;
	window.location.assign(`/oidc/login?next=${encodeURIComponent(next)}`);
}

/** Whether somebody was sent to sign in a moment ago, and so would go round in a circle. */
function justSignedIn(): boolean {
	try {
		return Date.now() - Number(sessionStorage.getItem(signedInKey) ?? 0) < 15_000;
	} catch {
		return false;
	}
}

/** A session that ended while the page was open: sign in again, and be back here. */
const watchSession: Interceptor = (next) => async (req) => {
	try {
		return await next(req);
	} catch (e) {
		if (failure(e).code === 'unauthenticated' && req.method.name !== 'Me' && !justSignedIn()) signIn();
		throw e;
	}
};

export async function readInfo(): Promise<Info> {
	let res: Response;
	try {
		res = await fetch('/console.json');
	} catch {
		throw new Failure('network', 'The control plane did not answer.');
	}
	if (!res.ok || !res.headers.get('content-type')?.includes('json')) throw new Failure(`http_${res.status}`, 'What serves this page is not the control plane of flux.');
	return res.json();
}

export function Start({ transport }: { transport?: Transport }) {
	const control = useMemo(() => createControl(transport ?? controlTransport([watchSession])), [transport]);
	const start = useLoad('start', async (): Promise<App | 'nobody'> => {
		const info = await readInfo();
		try {
			const me = await control.staff.me({});
			const token = import.meta.env.DEV && import.meta.env.VITE_FLUX_STAFF_TOKEN
				? fixed(import.meta.env.VITE_FLUX_STAFF_TOKEN)
				: passes(async () => {
						const v = await control.staff.pass({});
						return { pass: v.pass, expires: dateOf(v.dateExpired)?.getTime() ?? 0 };
					});
			return { info, me, can: abilities(me), control, admin: info.messageServer ? createAdmin({ url: info.messageServer, token }) : undefined };
		} catch (e) {
			if (failure(e).code !== 'unauthenticated' || !info.signIn) throw e;
			if (justSignedIn()) return 'nobody';
			signIn();
			return new Promise(() => {}); // The page is leaving.
		}
	});

	if (start.data === 'nobody') {
		return (
			<div className="gate">
				<h1>Not signed in</h1>
				<p>You came back from signing in, and the control plane does not know you. The browser may be refusing its cookie, or your account may have no part in this tenant.</p>
				<div>
					<Button look="primary" onClick={signIn}>
						Sign in
					</Button>
				</div>
			</div>
		);
	}
	if (start.data) {
		return (
			<AppProvider value={start.data}>
				<Console />
			</AppProvider>
		);
	}
	return <div className="gate">{start.error ? <Problem error={start.error} retry={start.reload} /> : <Loading />}</div>;
}
