#!/bin/sh
# What an operator of levyan does once to have it bill for flux: the product, its
# meters and prices, the plans, and the key flux calls with. See docs/billing.md.
set -eu

out=/run/flux/levyan.key
[ -e "${out}" ] && exit 0
until levyan-admin product ls >/dev/null 2>&1; do sleep 1; done
echo "levyan: setting flux up, once" >&2

levyan-admin product add --name Flux --yes flux
levyan-admin product configure --zone Asia/Seoul --channel mor --currency KRW --yes flux

meter() { # key unit kind aggregation name
	levyan-admin meter add --unit "$2" --kind "$3" --aggregation "$4" --name "$5" --yes flux "$1"
}
meter flux.events '{event}' flow sum 'Events'
meter flux.event_bytes By stock time_weighted_average 'Stored messages'
meter flux.file_bytes By stock time_weighted_average 'Stored files'
meter flux.boards '{board}' stock max 'Boards'

price() { # meter included unit-price per
	levyan-admin price add --channel mor --currency KRW --included "$2" --unit-price "$3" --per "$4" --desc 'the first price' --yes flux "$1"
}
price flux.events 10 5 1
price flux.event_bytes 1073741824 500 1073741824
price flux.file_bytes 1073741824 300 1073741824
price flux.boards 100 0 1

# New tenants get "free". In "pro" there is everything.
levyan-admin plan add --name Free --desc 'For a small site.' --initial \
	--on flux.search --limit flux.quota.events=1000 --limit flux.quota.boards=3 --yes flux free
levyan-admin plan add --name Pro --desc 'For a busy site.' \
	--on flux.files --on flux.search --on flux.webhooks --on flux.holds --limit flux.quota.events=1000000 --yes flux pro

umask 077
levyan-admin key issue --alias flux --yes flux | grep -o 'lvk_[A-Za-z0-9_-]*' >"${out}.tmp"
mv "${out}.tmp" "${out}"
