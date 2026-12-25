#!/usr/bin/env bash
# Lints and renders the chart with each of ci/*.yaml, and sees that mistakes are refused.
# Needs helm; no cluster. With kubeconform on the PATH the result is checked against the
# schemas of Kubernetes as well, which it downloads.
set -euo pipefail
cd "$(dirname "$0")/flux"

# Of these files, "file" is a site of its own, "git" is the same out of a git repository, and
# "remote" is beside a control plane.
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
refused --set image.tag=
refused --set image.digest=abc
refused --set existingSecret=
refused --set nats.enabled=false
refused --set directory.mode=remote
refused --set files.s3.url=https://b

# What becomes of the image, and of the label that says its version.
image() {
	want=$1 label=$2; shift 2
	out=$(helm template flux . -f ci/file-values.yaml -s templates/deployment.yaml "$@")
	got=$(sed -n 's/^ *image: "\(.*\)"$/\1/p' <<<"$out")
	version=$(sed -n 's/^ *app.kubernetes.io\/version: "\(.*\)"$/\1/p' <<<"$out" | sort -u)
	if [ "$got" != "$want" ] || [ "$version" != "$label" ]; then
		echo "FAIL $*: $got, version $version" >&2
		exit 1
	fi
	echo "ok   $got is version $version"
}
sum=sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
repo=ghcr.io/lesomnus/flux
image "$repo:v1" v1 --set image.tag=v1
image "$repo@$sum" v1 --set image.tag=v1 --set "image.digest=$sum"
image "$repo@$sum" sha256-0123456789ab --set image.tag= --set "image.digest=$sum"
image "$repo:main@$sum" main --set "image.tag=main@$sum"
long=$(printf 'a%.0s' $(seq 62))-_.b
image "$repo:$long" "${long:0:62}" --set "image.tag=$long"
