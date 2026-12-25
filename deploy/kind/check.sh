#!/usr/bin/env bash
# Puts the chart on a Kubernetes of its own (kind), uses it, replaces its servers and its
# NATS while clients chat, and the servers while there is no NATS, and takes it all down.
#
#   deploy/kind/check.sh        KEEP=1 leaves the cluster, SECONDS_OF_LOAD=60, and WORKERS=2
#                               has nodes of their own for the pods and looks at the spread
#
# Needs Docker, kind, kubectl, helm, curl, python3, Node 22.18 or later, a built SDK
# (`cd sdk && npm ci && npm run build`) and the port PORT (18600) of loopback.
set -euo pipefail
cd "$(dirname "$0")/../.."
cluster=${CLUSTER:-flux-check} port=${PORT:-18600} load=${SECONDS_OF_LOAD:-60} workers=${WORKERS:-0}
[ -f sdk/packages/core/dist/index.js ] || { echo "build the SDK first: cd sdk && npm ci && npm run build" >&2; exit 1; }
if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then echo "port $port is in use" >&2; exit 1; fi

tmp=$(mktemp -d)
export KUBECONFIG=$tmp/kubeconfig
finish() {
	status=$?
	if [ $status != 0 ]; then
		kubectl get pods -o wide >&2 || true
		kubectl logs -l app.kubernetes.io/component=server --prefix --tail 30 >&2 || true
	fi
	kill $(jobs -p) 2>/dev/null || true
	if [ -n "${KEEP:-}" ]; then echo "KUBECONFIG=$KUBECONFIG; kind delete cluster --name $cluster" >&2
	else kind delete cluster --name "$cluster" >&2; rm -rf "$tmp"; fi
	exit $status
}
trap finish EXIT
say() { printf '\n== %s\n' "$*"; }

say "a cluster, and two versions"
kind create cluster --name "$cluster" --wait 180s --config - <<YAML
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
nodes:
  - role: control-plane
    extraPortMappings: [{ containerPort: 30080, hostPort: $port, listenAddress: 127.0.0.1 }]
$(for ((i = 0; i < workers; i++)); do echo "  - role: worker"; done)
YAML
for v in one two; do
	docker build -q --build-arg VERSION=$v -t "flux-check:$v" . >/dev/null
	kind load docker-image --name "$cluster" "flux-check:$v"
done

say "three servers that begin at once, on an empty database"
kubectl apply -f deploy/kind/postgres.yaml
# The file is in a ConfigMap, but for one secret. Without one that it names no server starts.
sed 's/secret: only-for-development-user-tokens/secret_file: demo-hs/' deploy/directory.example.yaml >"$tmp/directory.yaml"
kubectl create configmap flux-directory --from-file="$tmp/directory.yaml"
kubectl create secret generic flux-directory --from-literal=demo-hs=only-for-development-user-tokens
kubectl create secret generic flux \
	--from-literal=database-url='postgres://flux:flux@postgres:5432/flux?sslmode=disable&pool_max_conns=10' \
	--from-literal=session-secrets="k1:$(openssl rand -hex 32)" --from-literal=nats-password="$(openssl rand -hex 32)"
kubectl rollout status deployment/postgres --timeout 180s
chart() {
	helm upgrade --install flux deploy/helm/flux --set image.repository=flux-check --set existingSecret=flux \
		--set directory.file.configMap=flux-directory --set directory.file.existingSecret=flux-directory --set replicaCount=3 \
		--set service.type=NodePort --set service.nodePort=30080 --wait --timeout 300s "$@" >/dev/null
}
# With workers no two nodes may differ by more than one server.
spread() {
	kubectl get pods -o wide
	[ "$workers" -gt 1 ] || return 0
	kubectl get pods -l app.kubernetes.io/component=server \
		-o go-template='{{range .items}}{{if not .metadata.deletionTimestamp}}{{.spec.nodeName}}{{"\n"}}{{end}}{{end}}' |
		sort | uniq -c | tee "$tmp/nodes"
	awk -v n="$workers" 'NR == 1 || $1 < min { min = $1 } $1 > max { max = $1 }
		END { exit !(NR == (n < 3 ? n : 3) && max - min <= 1) }' "$tmp/nodes" || { echo "servers are not spread" >&2; return 1; }
}
chart --set image.tag=one
spread
scripts/smoke.sh "http://localhost:$port"

say "a client on each server"
urls= n=0
for pod in $(kubectl get pods -l app.kubernetes.io/component=server -o name); do
	n=$((n + 1))
	kubectl port-forward "$pod" :8080 >"$tmp/forward-$n" &
	for _ in $(seq 50); do grep -q 127.0.0.1 "$tmp/forward-$n" && break; sleep 0.2; done
	urls+=,http://localhost:$(sed -n 's/.*127.0.0.1:\([0-9]*\) .*/\1/p' "$tmp/forward-$n")
done
node deploy/kind/watch.mjs "${urls#,}" 10 "$n" 10
kill $(jobs -p) 2>/dev/null || true

say "every server replaced under load"
node deploy/kind/watch.mjs "http://localhost:$port" "$load" 30 20 & watch=$!
sleep 10
time chart --set image.tag=two
wait $watch
spread

say "a board that is added to the ConfigMap"
printf '\n  - { id: late, tenant: demo, public_read: true }\n' >>"$tmp/directory.yaml"
kubectl create configmap flux-directory --from-file="$tmp/directory.yaml" --dry-run=client -o yaml | kubectl apply -f - 2>/dev/null
time for i in $(seq 180); do
	curl -fsS "http://localhost:$port/v1/boards/late/rooms/x/events" >/dev/null 2>&1 && break
	[ "$i" = 180 ] && { echo "no server took it in 3 minutes" >&2; exit 1; }
	sleep 1
done

say "NATS replaced under load"
node deploy/kind/watch.mjs "http://localhost:$port" 40 30 20 & watch=$!
sleep 10
kubectl delete pod -l app.kubernetes.io/component=nats --wait=false
wait $watch
scripts/smoke.sh "http://localhost:$port" >/dev/null

say "every server replaced under load while there is no NATS, which then comes back"
nats=deployment/flux-nats
servers=deployment/flux
node deploy/kind/watch.mjs "http://localhost:$port" 150 30 20 & watch=$!
sleep 5
kubectl scale "$nats" --replicas 0
kubectl wait --for=delete pod -l app.kubernetes.io/component=nats --timeout 60s
time { kubectl rollout restart "$servers"; kubectl rollout status "$servers" --timeout 120s; }
# A server that is about to end says 503, and may be asked a moment longer.
health=$(curl -fsS --retry 5 --retry-delay 1 "http://localhost:$port/healthz")
echo "$health"
grep -q '"bus":"away"' <<<"$health"
# It says so. It may fail as well: its socket hears nothing of a send that another server took in.
{ scripts/smoke.sh "http://localhost:$port" || true; } | grep WARN
kubectl scale "$nats" --replicas 1
kubectl rollout status "$nats" --timeout 60s
wait $watch
! curl -fsS "http://localhost:$port/healthz" | grep '"bus"' || { echo "NATS is back and a server does not see it" >&2; exit 1; }
say "it works"
