import { type ReactNode, useEffect, useRef, useState } from 'react';
import { byId } from './api/control.ts';
import { uuid } from './api/ids.ts';
import { AreaProvider, useApp, useArea } from './context.tsx';
import { count } from './format.ts';
import { chooseLanguage, type Language, languages, t, useLanguage } from './i18n/index.ts';
import { useLoad } from './load.ts';
import { AllAnalytics, TenantAnalytics } from './pages/analytics.tsx';
import { BillingBanner, BillingOfAll, BillingPage } from './pages/billing.tsx';
import { BoardPages, Boards, NewBoard } from './pages/boards.tsx';
import { Changes } from './pages/changes.tsx';
import { Data } from './pages/data.tsx';
import { Guide } from './pages/guide.tsx';
import { TenantEmoji } from './pages/emoji.tsx';
import { ImportPage } from './pages/import.tsx';
import { Search } from './pages/search.tsx';
import { Keys } from './pages/keys.tsx';
import { Deployment, TenantOverview, Tenants } from './pages/operator.tsx';
import { Bans, ParticipantPage, Participants, Roles, Staff, StaffLog } from './pages/people.tsx';
import { RoomPage } from './pages/rooms.tsx';
import { Held, Reports } from './pages/review.tsx';
import { TenantUsage } from './pages/usage.tsx';
import { WebhookPage, Webhooks } from './pages/webhooks.tsx';
import { Link, navigate, usePath, useSearch } from './router.tsx';
import { Button, Empty, Loading, Note, Problem, Said, SelectField } from './ui/index.tsx';

export function Console() {
	const { me, can, info, admin } = useApp();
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
			<Frame>{(can.operate && operatorPage(first, info.billing, !!admin)) || <Area parts={parts} />}</Frame>
		</AreaProvider>
	);
}

function operatorPage(page: string | undefined, billing: boolean, messages: boolean): ReactNode {
	if (page === 'tenants') return <Tenants />;
	if (page === 'deployment') return <Deployment />;
	if (page === 'accounts' && billing) return <BillingOfAll />;
	if (page === 'activity' && messages) return <AllAnalytics />;
	return undefined;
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

/** The pages of one tenant, whichever it is, below what all of them say of its bill. */
function Area({ parts }: { parts: string[] }) {
	return (
		<>
			<BillingBanner />
			<Page parts={parts} />
		</>
	);
}

function Page({ parts: [page, id, tab = ''] }: { parts: string[] }) {
	const { can, admin } = useApp();
	const [q] = useSearch();
	if (page === 'boards') {
		if (!id) return <Boards />;
		if (id === 'new' && can.addBoard) return <NewBoard />;
		if (['', 'settings'].includes(tab)) return <BoardPages key={id} id={id} tab={tab} />;
	}
	if (page === 'start' && can.addBoard) return <Guide />;
	if (page === 'keys' && can.seeKeys) return <Keys />;
	if (page === 'staff' && can.seePeople) return <Staff />;
	if (page === 'billing' && can.seeBilling) return <BillingPage />;
	if (page === 'changes' && can.seeChanges) return <Changes />;

	// The rest is the message server's.
	const theirs = page === 'boards' || ['participants', 'bans', 'roles', 'analytics', 'usage', 'log', 'held', 'emoji', 'reports', 'webhooks', 'data', 'search'].includes(page ?? '');
	if (theirs && !admin) return <Note tone="warn" title={t.start.noServer}>{t.start.noServerHint}</Note>;
	if (theirs && can.moderate) {
		if (page === 'boards' && id) {
			const name = q.get('name');
			if (tab === 'room' && name) return <RoomPage key={name} board={id} name={name} />;
			if (tab === 'import' && can.administer) return <ImportPage key={id} board={id} name={name ?? ''} />;
			if (tab === 'rooms' || tab === 'analytics' || tab === 'usage' || tab === 'blocklist' || tab === 'emoji' || tab === 'guard') return <BoardPages key={id} id={id} tab={tab} />;
		}
		if (page === 'search') return <Search />;
		if (page === 'emoji') return <TenantEmoji />;
		if (page === 'held') return <Held />;
		if (page === 'reports') return <Reports />;
		if (page === 'participants') return id ? <ParticipantPage key={id} participant={id} /> : <Participants />;
		if (page === 'bans') return <Bans />;
		if (page === 'roles') return <Roles />;
		if (page === 'analytics') return <TenantAnalytics />;
		if (page === 'usage') return <TenantUsage />;
		if (page === 'log' && can.administer) return <StaffLog />;
		if (page === 'data' && can.administer) return <Data />;
		if (page === 'webhooks' && can.administer) return id ? <WebhookPage key={id} id={Number(id)} /> : <Webhooks />;
	}
	return (
		<Empty title={t.start.noPage}>
			{t.start.noPageHint} <Link to="/">{t.start.home}</Link>
		</Empty>
	);
}

/** What is around every page. `bare` is while it is not known whose pages they are. */
function Frame({ children, opened, bare }: { children: ReactNode; opened?: boolean; bare?: boolean }) {
	const { me, can, info, admin } = useApp();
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
				{t.nav.skip}
			</a>
			<div className="side">
				<div className="brand">
					<b>flux</b>
					<span className="hint">{me.tenantName || me.tenantAlias}</span>
				</div>
				{can.operate && (
					<nav aria-label={t.nav.deployment}>
						<h2>{t.nav.deployment}</h2>
						<Nav to="/tenants" also={!opened}>
							{t.nav.tenants}
						</Nav>
						{admin && <Nav to="/activity">{t.nav.activity}</Nav>}
						{info.billing && <Nav to="/accounts">{t.nav.accounts}</Nav>}
						<Nav to="/deployment">{t.nav.servers}</Nav>
					</nav>
				)}
				{!bare && <TenantNav />}
				<div className="foot">
					<span>
						{me.holderName || me.holderAlias}
						{can.operate && <span className="hint">, {t.nav.operator}</span>}
					</span>
					<div className="prefs">
						<Theme />
						<LanguageSwitch />
					</div>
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

/** How many there are to look at, beside the page that has them. */
function Waiting({ of }: { of?: { n: number; more: boolean } }) {
	if (!of?.n) return null;
	const n = `${count(of.n)}${of.more ? '+' : ''}`;
	return (
		<span className="badge warn" title={t.nav.waiting(n)}>
			{n}
		</span>
	);
}

function TenantNav() {
	const { can, admin } = useApp();
	const { base, name, matters } = useArea();
	const messages = admin && can.moderate;
	return (
		<nav aria-label={name}>
			{(can.operate || base) && <h2>{name}</h2>}
			{base && (
				<Nav to={base} also={false}>
					{t.nav.overview}
				</Nav>
			)}
			<Nav to={`${base}/boards`}>{t.nav.boards}</Nav>
			{can.seeKeys && <Nav to={`${base}/keys`}>{t.nav.keys}</Nav>}
			{messages && (
				<>
					<Nav to={`${base}/held`}>
						{t.nav.held} <Waiting of={matters.data?.held} />
					</Nav>
					<Nav to={`${base}/reports`}>
						{t.nav.reports} <Waiting of={matters.data?.reports} />
					</Nav>
					<Nav to={`${base}/search`}>{t.nav.search}</Nav>
					<Nav to={`${base}/participants`}>{t.nav.participants}</Nav>
					<Nav to={`${base}/bans`}>{t.nav.bans}</Nav>
					<Nav to={`${base}/roles`}>{t.nav.roles}</Nav>
					<Nav to={`${base}/analytics`}>{t.nav.analytics}</Nav>
					<Nav to={`${base}/usage`}>{t.nav.usage}</Nav>
					{can.administer && <Nav to={`${base}/log`}>{t.nav.log}</Nav>}
					{can.administer && <Nav to={`${base}/webhooks`}>{t.nav.webhooks}</Nav>}
					{can.administer && <Nav to={`${base}/data`}>{t.nav.data}</Nav>}
				</>
			)}
			{can.seeBilling && <Nav to={`${base}/billing`}>{t.nav.billing}</Nav>}
			{can.seeChanges && <Nav to={`${base}/changes`}>{t.nav.changes}</Nav>}
			{can.seePeople && <Nav to={`${base}/staff`}>{t.nav.staff}</Nav>}
		</nav>
	);
}

function SignOut() {
	const { info } = useApp();
	if (!info.signIn) return null;
	return (
		<form className="plain" method="post" action="/oidc/logout">
			<Button type="submit" small>
				{t.nav.signOut}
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
		<SelectField
			label={t.nav.theme}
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
			<option value="">{t.nav.themeSystem}</option>
			<option value="light">{t.nav.themeLight}</option>
			<option value="dark">{t.nav.themeDark}</option>
		</SelectField>
	);
}

function LanguageSwitch() {
	const v = useLanguage();
	return (
		<SelectField label={t.nav.language} value={v} onChange={(e) => chooseLanguage(e.target.value as Language)}>
			{languages.map((l) => (
				<option key={l.value} value={l.value} lang={l.value}>
					{l.label}
				</option>
			))}
		</SelectField>
	);
}
