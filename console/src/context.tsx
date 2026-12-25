import { createContext, type ReactNode, use } from 'react';
import type { FluxAdmin } from '@lesomnus/flux-admin';
import type { TenantUsage } from '../gen/app/usage_pb.js';
import { type Board, byId, type Control, covers, everything, type Me } from './api/control.ts';
import { bytes, uuid } from './api/ids.ts';
import { short } from './format.ts';
import { t } from './i18n/index.ts';
import { type Loaded, useEvery, useLoad } from './load.ts';

/** `/console.json`: what the control plane tells the page before anybody signs in. */
export interface Info {
	messageServer: string;
	roster: string;
	version: string;
	signIn: boolean;
	issuer: string;
	directory: boolean;
}

export interface Can {
	operate: boolean;
	addBoard: boolean;
	editBoard: boolean;
	eraseBoard: boolean;
	seeKeys: boolean;
	issueKey: boolean;
	renameKey: boolean;
	eraseKey: boolean;
	seePeople: boolean;
	/** The control plane's trail. */
	seeChanges: boolean;
	/** What the tenant may use, and what it uses. */
	seePlan: boolean;
	/** Redact, ban, mute, close rooms, read usage. */
	moderate: boolean;
	/** The rest of the message server's administration. */
	administer: boolean;
}

/** What to show. The servers decide again on each call. */
export function abilities(me: Me): Can {
	const may = (method: string) => me.methods.some((held) => covers(held, method));
	const administer = may('/flux.Permission/Administer');
	return {
		operate: me.operator,
		addBoard: may('/flux.BoardService/Add'),
		editBoard: may('/flux.BoardService/Update'),
		eraseBoard: may('/flux.BoardService/Erase'),
		seeKeys: may('/flux.OperatorKeyService/List'),
		issueKey: may('/flux.OperatorKeyService/Issue'),
		renameKey: may('/flux.OperatorKeyService/Rename'),
		eraseKey: may('/flux.OperatorKeyService/Erase'),
		seePeople: may('/flux.HolderService/List'),
		seeChanges: may('/flux.AuditService/List'),
		seePlan: may('/flux.UsageService/Get'),
		moderate: administer || may('/flux.Permission/Moderate'),
		administer,
	};
}

export interface App {
	info: Info;
	me: Me;
	can: Can;
	control: Control;
	/** Absent when the control plane was told of no message server. */
	admin?: FluxAdmin;
}

const AppContext = createContext<App | null>(null);
export const AppProvider = ({ value, children }: { value: App; children: ReactNode }) => <AppContext value={value}>{children}</AppContext>;

export function useApp(): App {
	const app = use(AppContext);
	if (!app) throw new Error('outside of the app');
	return app;
}

export function useAdmin(): FluxAdmin {
	const { admin } = useApp();
	if (!admin) throw new Error('no message server');
	return admin;
}

/** The tenant whose pages these are: the caller's own, or one the operator opened. */
export interface Area {
	id: string;
	alias: string;
	name: string;
	/** What the paths of its pages begin with. */
	base: string;
	boards: Loaded<{ items: Board[]; more: boolean }>;
	/** What staff have to look at: how many, and whether there are more. Absent when that is not known. */
	matters: Loaded<{ held: Matter; reports: Matter } | undefined>;
	/** The plan and what is used of it. Absent for who may not see it. */
	plan: Loaded<TenantUsage | undefined>;
	/** What a board is called, or its id when it is not (or no longer) known. */
	boardName(id: string): string;
	/** Whether it is certain that there is no such board any more. */
	gone(id: string): boolean;
}

interface Matter {
	n: number;
	more: boolean;
}

const AreaContext = createContext<Area | null>(null);

export function useArea(): Area {
	const area = use(AreaContext);
	if (!area) throw new Error('outside of a tenant');
	return area;
}

export function AreaProvider({ id, alias, name, base, children }: { id: string; alias: string; name: string; base: string; children: ReactNode }) {
	const { control, admin, can } = useApp();
	const boards = useLoad(`boards ${id}`, () =>
		everything((after) => control.board.list({ filters: [{ tenant: byId(id) }], size: 100, after })),
	);
	const matters = useLoad(`matters ${id}`, async () => {
		if (!admin || !can.moderate) return undefined;
		const of = (v: { items: readonly unknown[]; next: string | null }) => ({ n: v.items.length, more: !!v.next });
		const [held, reports] = await Promise.all([admin.tenant(id).held({ limit: 100 }).page(), admin.tenant(id).reports({ limit: 100 }).page()]);
		return { held: of(held), reports: of(reports) };
	});
	const plan = useLoad(`plan and usage ${id}`, async () => (can.seePlan ? control.usage.get({ tenant: bytes(id) }) : undefined));
	useEvery(60_000, () => {
		matters.reload();
		plan.reload();
	});
	const names = new Map(boards.data?.items.map((b) => [uuid(b.id), b.name || b.alias]));
	const gone = (b: string) => !!boards.data && !boards.data.more && !names.has(b);
	return <AreaContext value={{ id, alias, name, base, boards, matters, plan, boardName: (b) => names.get(b) ?? (gone(b) ? t.boards.deleted(short(b)) : b), gone }}>{children}</AreaContext>;
}
