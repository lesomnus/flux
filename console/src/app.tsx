import { type ReactNode, useEffect, useRef, useState } from 'react';
import { byId } from './api/control.ts';
import { uuid } from './api/ids.ts';
import { AreaProvider, useApp, useArea } from './context.tsx';
import { useLoad } from './load.ts';
import { BoardPages, Boards, NewBoard } from './pages/boards.tsx';
import { Keys } from './pages/keys.tsx';
import { Deployment, TenantOverview, Tenants } from './pages/operator.tsx';
import { Bans, ParticipantPage, Participants, Roles, Staff, StaffLog } from './pages/people.tsx';
import { RoomPage } from './pages/rooms.tsx';
import { TenantUsage } from './pages/usage.tsx';
import { Link, navigate, usePath, useSearch } from './router.tsx';
import { Button, Empty, Loading, Note, Problem, Said } from './ui/index.tsx';

export function Console() {
	const { me, can } = useApp();
	const path = usePath();
	const own = { id: uuid(me.tenant), alias: me.tenantAlias, name: me.tenantName || me.tenantAlias };
	const parts = path.split('/').filter(Boolean).map(decode);
	const home = can.operate ? '/tenants' : '/boards';

	useEffect(() => {
		if (path === '/') navigate(home, { replace: true });
	}, [path, home]);
	if (path === '/') return null;

	const [first, id, ...rest] = parts;
	if (can.operate && first === 'tenants' && id) return <Opened key={id} id={id} parts={rest} />;
	return (
		<AreaProvider key={own.id} {...own} base="">
			<Frame>{can.operate && first === 'tenants' ? <Tenants /> : can.operate && first === 'deployment' ? <Deployment /> : <Area parts={parts} />}</Frame>
		</AreaProvider>
	);
}

function decode(v: string): string {
	try {
		return decodeURIComponent(v);
	} catch {
		return v;
	}
}

/** The pages of a tenant that is not the operator's own. */
function Opened({ id, parts }: { id: string; parts: string[] }) {
	const { control } = useApp();
	const tenant = useLoad(`tenant ${id}`, () => Promise.resolve().then(() => control.tenant.get({ ref: byId(id), select: { all: true } })));
	const t = tenant.data;
	if (!t) return <Frame bare>{tenant.error ? <Problem error={tenant.error} retry={tenant.reload} /> : <Loading />}</Frame>;
	return (
		<AreaProvider id={id} alias={t.alias} name={t.name || t.alias} base={`/tenants/${id}`}>
			<Frame opened>{parts.length === 0 ? <TenantOverview tenant={tenant} /> : <Area parts={parts} />}</Frame>
		</AreaProvider>
	);
}

/** The pages of one tenant, whichever it is. */
function Area({ parts: [page, id, tab = ''] }: { parts: string[] }) {
	const { can, admin } = useApp();
	const [q] = useSearch();
	if (page === 'boards') {
		if (!id) return <Boards />;
		if (id === 'new' && can.addBoard) return <NewBoard />;
		if (['', 'settings'].includes(tab)) return <BoardPages key={id} id={id} tab={tab} />;
	}
	if (page === 'keys' && can.seeKeys) return <Keys />;
	if (page === 'staff' && can.seePeople) return <Staff />;

	// The rest is the message server's.
	const theirs = page === 'boards' || ['participants', 'bans', 'roles', 'usage', 'log'].includes(page ?? '');
	if (theirs && !admin) return <Note tone="warn" title="No message server">The control plane was not told where it is (console.message_server), so there is nothing to show of rooms and messages.</Note>;
	if (theirs && can.moderate) {
		if (page === 'boards' && id) {
			const name = q.get('name');
			if (tab === 'room' && name) return <RoomPage key={name} board={id} name={name} />;
			if (tab === 'rooms' || tab === 'usage') return <BoardPages key={id} id={id} tab={tab} />;
		}
		if (page === 'participants') return id ? <ParticipantPage key={id} participant={id} /> : <Participants />;
		if (page === 'bans') return <Bans />;
		if (page === 'roles') return <Roles />;
		if (page === 'usage') return <TenantUsage />;
		if (page === 'log' && can.administer) return <StaffLog />;
	}
	return (
		<Empty title="There is no such page">
			Or none that your role shows. <Link to="/">Go to the start</Link>
		</Empty>
	);
}

/** What is around every page. `bare` is while it is not known whose pages they are. */
function Frame({ children, opened, bare }: { children: ReactNode; opened?: boolean; bare?: boolean }) {
	const { me, can } = useApp();
	const path = usePath();
	const main = useRef<HTMLElement>(null);
	const before = useRef(path);
	useEffect(() => {
		// A page of its own to a screen reader, as a load would be.
		if (before.current !== path) main.current?.focus({ preventScroll: true });
		before.current = path;
	}, [path]);
	return (
		<div className="frame">
			<a className="skip" href="#main">
				Skip to the page
			</a>
			<div className="side">
				<div className="brand">
					<b>flux</b>
					<span className="hint">{me.tenantName || me.tenantAlias}</span>
				</div>
				{can.operate && (
					<nav aria-label="Deployment">
						<h2>Deployment</h2>
						<Nav to="/tenants" also={!opened}>
							Tenants
						</Nav>
						<Nav to="/deployment">Usage and servers</Nav>
					</nav>
				)}
				{!bare && <TenantNav />}
				<div className="foot">
					<span>
						{me.holderName || me.holderAlias}
						{can.operate && <span className="hint">, operator</span>}
					</span>
					<Theme />
					<SignOut />
				</div>
			</div>
			<main id="main" ref={main} tabIndex={-1}>
				{children}
			</main>
			<Said />
		</div>
	);
}

function Nav({ to, also = true, children }: { to: string; also?: boolean; children: ReactNode }) {
	const path = usePath();
	const here = path === to || (also && path.startsWith(`${to}/`));
	return (
		<Link to={to} aria-current={here ? 'page' : undefined}>
			{children}
		</Link>
	);
}

function TenantNav() {
	const { can, admin } = useApp();
	const { base, name } = useArea();
	const messages = admin && can.moderate;
	return (
		<nav aria-label={name}>
			{(can.operate || base) && <h2>{name}</h2>}
			{base && (
				<Nav to={base} also={false}>
					Overview
				</Nav>
			)}
			<Nav to={`${base}/boards`}>Boards</Nav>
			{can.seeKeys && <Nav to={`${base}/keys`}>Keys</Nav>}
			{messages && (
				<>
					<Nav to={`${base}/participants`}>Participants</Nav>
					<Nav to={`${base}/bans`}>Bans and mutes</Nav>
					<Nav to={`${base}/roles`}>Roles</Nav>
					<Nav to={`${base}/usage`}>Usage</Nav>
					{can.administer && <Nav to={`${base}/log`}>Staff log</Nav>}
				</>
			)}
			{can.seePeople && <Nav to={`${base}/staff`}>Staff</Nav>}
		</nav>
	);
}

function SignOut() {
	const { info } = useApp();
	if (!info.signIn) return null;
	return (
		<form className="plain" method="post" action="/oidc/logout">
			<Button type="submit" small>
				Sign out
			</Button>
		</form>
	);
}

const themeKey = 'flux.console.theme';

export function applyTheme(v = read()) {
	if (v) document.documentElement.dataset.theme = v;
	else delete document.documentElement.dataset.theme;
}

function read(): string {
	try {
		return localStorage.getItem(themeKey) ?? '';
	} catch {
		return '';
	}
}

function Theme() {
	const [v, setV] = useState(read);
	return (
		<select
			aria-label="Colours"
			value={v}
			onChange={(e) => {
				setV(e.target.value);
				applyTheme(e.target.value);
				try {
					localStorage.setItem(themeKey, e.target.value);
				} catch {
					// It lasts until the page is closed.
				}
			}}
		>
			<option value="">Colours of the system</option>
			<option value="light">Light</option>
			<option value="dark">Dark</option>
		</select>
	);
}
