#!/usr/bin/env bash
# Lints and renders the chart with each of ci/*.yaml, sees that mistakes are refused, and
# packages it as a release does, without publishing it.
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

# The password of NATS is not among the arguments, which the list of processes shows.
args=$(helm template flux . -f ci/file-values.yaml -s templates/nats.yaml | sed -n '/ args:/,/ env:/p')
if [ -z "$args" ] || grep -qi 'pass' <<<"$args"; then
	echo "FAIL the arguments of NATS have its password: $args" >&2
	exit 1
fi
echo "ok   NATS has no password in its arguments"

# What becomes of the image, and of the label that says its version.
chart=.
image() {
	want=$1 label=$2; shift 2
	out=$(helm template flux "$chart" -f ci/file-values.yaml -s templates/deployment.yaml "$@")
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

# A checkout names no image, and says so.
err=$(helm template flux . -f ci/file-values.yaml --set image.tag= 2>&1 >/dev/null) || true
grep -q 'image.tag or image.digest is needed' <<<"$err" || { echo "FAIL a checkout without an image: $err" >&2; exit 1; }
echo "ok   a checkout asks for an image"

# A release, packaged as in .github/workflows/image.yml, goes by its own version.
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
helm package . --version 1.2.3 --app-version 1.2.3 --destination "$tmp" >/dev/null
chart=$tmp/flux-1.2.3.tgz
image "$repo:1.2.3" 1.2.3 --set image.tag=
image "$repo:v1" v1 --set image.tag=v1
image "$repo@$sum" sha256-0123456789ab --set image.tag= --set "image.digest=$sum"
