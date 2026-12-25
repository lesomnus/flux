#!/bin/sh
# What an operator of roster does once to have flux beside it: a tenant for whoever
# runs flux and one for a customer, somebody in each, flux installed in both, and
# the keys. Run beside roster's databases. See docs/control.md for each step.
set -eu

: "${PASSWORD:=correct horse battery staple}"
out=/run/flux
[ -e "${out}/roster.key" ] && exit 0
echo "seed: standing the tenants up, once" >&2

r() { roster --as admin "$@" >/dev/null; }

person() { # tenant alias role
	r holder add "@$1/$2"
	printf '{"role":{"slug":{"alias":"%s","tenant":{"alias":"%s"}}},"holder":{"slug":{"alias":"%s","tenant":{"alias":"%s"}}}}' "$3" "$1" "$2" "$1" |
		r binding add -
	printf '%s' "${PASSWORD}" | r vouch set --password-stdin "@$1/$2"
}

for t in ops acme; do
	r tenant add "@${t}"
	r app install --tenant "${t}" --file /flux.yaml --administer admin
	printf '{"tenant":{"alias":"%s"},"name":"%s.flux.localhost"}' "${t}" "${t}" | r host add -
done
person ops olga flux-admin
person acme alice flux-admin
person acme mia flux-moderator

umask 077
roster login provision --out "${out}" >/dev/null
roster --as admin control key add \
	--allow /roster.NominationService/List,/roster.FrontService/WhoseHost,/roster.SyncService/Watch \
	flux 2>/dev/null >"${out}/roster.key.tmp"
mv "${out}/roster.key.tmp" "${out}/roster.key"
