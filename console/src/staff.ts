import { byId, everything } from './api/control.ts';
import { uuid } from './api/ids.ts';
import { useApp, useArea } from './context.tsx';
import { short } from './format.ts';
import { t } from './i18n/index.ts';
import { useLoad } from './load.ts';

/**
 * What to call who did something, given as the staff log has it: `staff/<id>` or
 * `operator/<id>`. The operator's people are of another tenant, whom a customer
 * cannot look up, so to them it is the operator and no name.
 */
export function useStaff(): (by: string, name?: string | null) => string {
	const { control, can, me } = useApp();
	const { id } = useArea();
	const own = uuid(me.tenant);
	const people = useLoad(`people ${id}`, async () => {
		if (!can.seePeople) return [];
		const of = [...new Set([id, own])].map((v) => ({ tenant: byId(v) }));
		return (await everything((after) => control.holder.list({ filters: of, size: 100, after }))).items;
	});
	const names = new Map([[uuid(me.holder), me.holderName || me.holderAlias], ...(people.data ?? []).map((h): [string, string] => [uuid(h.id), h.name || h.alias])]);
	return (by, then) => {
		if (by === 'flux') return by; // the server itself, of a check that does not answer
		const [kind, who = ''] = by.split(/\/(.*)/s);
		// The log has what they were called when they did it.
		const name = then ?? names.get(who);
		return kind === 'operator' ? t.people.byOperator(name ?? '') : (name ?? short(who));
	};
}
