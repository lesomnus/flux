{{- define "flux.name" -}}
{{- if contains "flux" .Release.Name }}{{ .Release.Name | trunc 50 | trimSuffix "-" }}{{ else }}{{ printf "%s-flux" .Release.Name | trunc 50 | trimSuffix "-" }}{{ end }}
{{- end }}

{{- define "flux.selector" -}}
app.kubernetes.io/name: flux
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "flux.labels" -}}
{{ include "flux.selector" . }}
app.kubernetes.io/version: {{ .Values.image.tag | default .Chart.AppVersion | trunc 63 | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end }}

{{/* Mistakes that would otherwise show as pods that do not start, or as events that nobody hears. */}}
{{- define "flux.check" -}}
{{- $v := .Values }}
{{- if not $v.image.repository }}{{ fail "image.repository is needed: no image of flux is published" }}{{ end }}
{{- if not $v.existingSecret }}{{ fail "existingSecret is needed: values.yaml lists its keys" }}{{ end }}
{{- if and $v.nats.enabled $v.nats.external }}{{ fail "nats.enabled and nats.external exclude each other" }}{{ end }}
{{- $most := int $v.replicaCount }}
{{- if $v.autoscaling.enabled }}{{ $most = int $v.autoscaling.maxReplicas }}{{ end }}
{{- if and (gt $most 1) (not (or $v.nats.enabled $v.nats.external)) }}{{ fail "more than one replica needs nats.enabled or nats.external" }}{{ end }}
{{- if eq $v.directory.mode "file" }}
{{- if not $v.directory.file.existingSecret }}{{ fail "directory.file.existingSecret is needed with directory.mode: file" }}{{ end }}
{{- else if eq $v.directory.mode "remote" }}
{{- if not $v.directory.url }}{{ fail "directory.url is needed with directory.mode: remote" }}{{ end }}
{{- else }}{{ fail "directory.mode is file or remote" }}{{ end }}
{{- if and $v.files.s3.url (not $v.files.url) }}{{ fail "files.url is needed with files.s3.url" }}{{ end }}
{{- if and $v.ingress.enabled (not $v.ingress.host) }}{{ fail "ingress.host is needed with ingress.enabled" }}{{ end }}
{{- end }}
