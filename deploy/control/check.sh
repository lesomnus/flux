#!/bin/sh
# Signs in to the running development stack as a browser would -- the control
# plane, the issuer, roster's sign-in page and back -- and calls with the session.
#
#   deploy/control/check.sh acme alice BoardService/List '{}'
#
# Needs curl. TLS is not verified: the certificate is the stack's own.
set -eu

tenant=${1:-acme} who=${2:-alice} method=${3:-StaffService/Me} body=${4:-'{}'}
base=https://${tenant}.flux.localhost:18443
login=https://login.flux.localhost:18443
: "${PASSWORD:=correct horse battery staple}"

jar=$(mktemp)
trap 'rm -f "${jar}"' EXIT
c() { curl -sSk -c "${jar}" -b "${jar}" "$@"; }

# Up to the sign-in page, which has the challenge in its address.
at=$(c -L -o /dev/null -w '%{url_effective}' "${base}/oidc/login?next=/")
challenge=$(printf '%s' "${at}" | sed -n 's/.*login_challenge=\([^&]*\).*/\1/p')
[ -n "${challenge}" ] || { echo "check: no sign-in page: ${at}" >&2; exit 1; }

c -f -o /dev/null -X POST "${login}/session?login_challenge=${challenge}" \
	-H 'content-type: application/json' -d "{\"alias\":\"${who}\",\"password\":\"${PASSWORD}\"}" ||
	{ echo "check: the password was refused" >&2; exit 1; }
to=$(c -X POST "${login}/accept?login_challenge=${challenge}" |
	sed 's/.*"redirect_to":"//; s/".*//; s|\\u0026|\&|g')
end=$(c -L -o /dev/null -w '%{http_code} %{url_effective}' "${to}")
[ "${end}" = "200 ${base}/" ] || { echo "check: did not come back signed in: ${end}" >&2; exit 1; }

c -w '\n[%{http_code}]\n' "${base}/flux.${method}" \
	-H 'content-type: application/json' -H 'connect-protocol-version: 1' -d "${body}"
