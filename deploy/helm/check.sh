#!/usr/bin/env bash
# Lints and renders the chart with each of ci/*.yaml, and sees that mistakes are refused.
# Needs helm; no cluster. With kubeconform on the PATH the result is checked against the
# schemas of Kubernetes as well, which it downloads.
set -euo pipefail
cd "$(dirname "$0")/flux"

# Of these files, "file" is a site of its own, "remote" is beside a control plane.
for f in ci/*-values.yaml; do
	helm lint --strict . -f "$f" --quiet
	out=$(helm template flux . -f "$f")
	if command -v kubeconform >/dev/null; then
		kubeconform -strict -summary -ignore-missing-schemas <<<"$out"
	fi
	echo "ok   $f: $(grep -c '^kind:' <<<"$out") objects"
done

refused() {
	if helm template flux . -f ci/file-values.yaml "$@" >/dev/null 2>&1; then
		echo "FAIL taken: $*" >&2
		exit 1
	fi
	echo "ok   refused: $*"
}
refused --set image.repository=
refused --set existingSecret=
refused --set nats.enabled=false
refused --set directory.mode=remote
refused --set files.s3.url=https://b
