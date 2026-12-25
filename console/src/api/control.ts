import { type Client, createClient, type Interceptor, type Transport } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-web';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { type Board } from '../../gen/app/board_pb.js';
import { BoardService } from '../../gen/app/board_svc_pb.js';
import { type OperatorKey } from '../../gen/app/operator_key_pb.js';
import { OperatorKeyService } from '../../gen/app/operator_key_svc_pb.js';
import { PlanService, TenantPlanService } from '../../gen/app/plan_svc_pb.js';
import { type StaffMeResponse, StaffService } from '../../gen/app/staff_pb.js';
import { TenantSecretService } from '../../gen/app/tenant_secret_svc_pb.js';
import { UsageService } from '../../gen/app/usage_pb.js';
import { type Audit } from '../../gen/flux/payday/audit_pb.js';
import { AuditService } from '../../gen/flux/payday/audit_svc_pb.js';
import { type Holder } from '../../gen/flux/payday/holder_pb.js';
import { HolderService } from '../../gen/flux/payday/holder_svc_pb.js';
import { type Tenant } from '../../gen/flux/payday/tenant_pb.js';
import { TenantService } from '../../gen/flux/payday/tenant_svc_pb.js';
import { t } from '../i18n/index.ts';
import { bytes } from './ids.ts';
import { Failure } from './failure.ts';

export type { Audit, Board, Holder, OperatorKey, StaffMeResponse as Me, Tenant };

export interface Control {
	board: Client<typeof BoardService>;
	key: Client<typeof OperatorKeyService>;
	tenant: Client<typeof TenantService>;
	secret: Client<typeof TenantSecretService>;
	holder: Client<typeof HolderService>;
	staff: Client<typeof StaffService>;
	audit: Client<typeof AuditService>;
	plan: Client<typeof PlanService>;
	tenantPlan: Client<typeof TenantPlanService>;
	usage: Client<typeof UsageService>;
}

export function createControl(transport: Transport): Control {
	return {
		board: createClient(BoardService, transport),
		key: createClient(OperatorKeyService, transport),
		tenant: createClient(TenantService, transport),
		secret: createClient(TenantSecretService, transport),
		holder: createClient(HolderService, transport),
		staff: createClient(StaffService, transport),
		audit: createClient(AuditService, transport),
		plan: createClient(PlanService, transport),
		tenantPlan: createClient(TenantPlanService, transport),
		usage: createClient(UsageService, transport),
	};
}

/** The control plane this page came from; the session is a cookie of its name. */
export function controlTransport(interceptors: Interceptor[] = []): Transport {
	return createConnectTransport({ baseUrl: '/', interceptors });
}

/** A reference to a row by its id as a UUID string. */
export function byId(id: string) {
	const value = bytes(id);
	if (!value) throw new Failure('not_found', t.errors.noId(id));
	return { key: { case: 'id' as const, value } };
}

/** How many rows {@link everything} reads before it gives up on having them all. */
export const mostRows = 1000;

/** Every page of a list, up to {@link mostRows}. */
export async function everything<T>(page: (after: string) => Promise<{ items: T[]; next: string }>): Promise<{ items: T[]; more: boolean }> {
	const items: T[] = [];
	let after = '';
	do {
		const v = await page(after);
		items.push(...v.items);
		after = v.next;
	} while (after && items.length < mostRows);
	return { items, more: after !== '' };
}

export function dateOf(t: Parameters<typeof timestampDate>[0] | undefined): Date | undefined {
	return t && timestampDate(t);
}

/** Whether what somebody holds, a method or a pattern like `/flux.*\/*`, covers a method. */
export function covers(held: string, want: string): boolean {
	if (held === want) return true;
	const h = parts(held);
	const w = parts(want);
	return !!h && !!w && h.every((v, i) => v === '*' || v === w[i]);
}

function parts(method: string): string[] | undefined {
	return /^\/(.+)\.([^./]+)\/([^/]+)$/.exec(method)?.slice(1);
}
