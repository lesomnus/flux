{{- define "flux.name" -}}
{{- if contains "flux" .Release.Name }}{{ .Release.Name | trunc 50 | trimSuffix "-" }}{{ else }}{{ printf "%s-flux" .Release.Name | trunc 50 | trimSuffix "-" }}{{ end }}
{{- end }}

{{- define "flux.selector" -}}
app.kubernetes.io/name: flux
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/* The tag that was given, or else that of the release the chart is of. Empty beside a digest alone, and in a checkout, whose appVersion is 0.0.0. */}}
{{- define "flux.tag" -}}
{{- if .Values.image.tag }}{{ .Values.image.tag }}{{ else if not (or .Values.image.digest (eq .Chart.AppVersion "0.0.0")) }}{{ .Chart.AppVersion }}{{ end }}
{{- end }}

{{- define "flux.image" -}}
{{- with .Values.image }}{{ .repository }}{{ if .digest }}@{{ .digest }}{{ else }}:{{ include "flux.tag" $ }}{{ end }}{{ end }}
{{- end }}

{{/* A label of the tag, whatever is in it, or of the digest when there is no tag. */}}
{{- define "flux.version" -}}
{{- $tag := include "flux.tag" . | splitList "@" | first | default (.Values.image.digest | replace ":" "-" | trunc 19) }}
{{- regexReplaceAll "[^A-Za-z0-9_.-]" $tag "-" | trunc 63 | trimAll "-_." }}
{{- end }}

{{- define "flux.labels" -}}
{{ include "flux.selector" . }}
{{- with include "flux.version" . }}
app.kubernetes.io/version: {{ . | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end }}

{{/* Mistakes that would otherwise show as pods that do not start, or as events that nobody hears. */}}
{{- define "flux.check" -}}
{{- $v := .Values }}
{{- if not $v.image.repository }}{{ fail "image.repository is needed" }}{{ end }}
{{- if not (or (include "flux.tag" .) $v.image.digest) }}{{ fail "image.tag or image.digest is needed: this chart is from a checkout, not a release" }}{{ end }}
{{- if and $v.image.digest (not (regexMatch "^sha256:[0-9a-f]{64}$" $v.image.digest)) }}{{ fail "image.digest is sha256: and 64 hex digits" }}{{ end }}
{{- if not $v.existingSecret }}{{ fail "existingSecret is needed: values.yaml lists its keys" }}{{ end }}
{{- if and $v.nats.enabled $v.nats.external }}{{ fail "nats.enabled and nats.external exclude each other" }}{{ end }}
{{- $most := int $v.replicaCount }}
{{- if $v.autoscaling.enabled }}{{ $most = int $v.autoscaling.maxReplicas }}{{ end }}
{{- if and (gt $most 1) (not (or $v.nats.enabled $v.nats.external)) }}{{ fail "more than one replica needs nats.enabled or nats.external" }}{{ end }}
{{- if eq $v.directory.mode "file" }}
{{- if not (or $v.directory.file.existingSecret $v.directory.file.configMap) }}{{ fail "directory.file.configMap or directory.file.existingSecret is needed with directory.mode: file" }}{{ end }}
{{- else if eq $v.directory.mode "remote" }}
{{- if not $v.directory.url }}{{ fail "directory.url is needed with directory.mode: remote" }}{{ end }}
{{- else }}{{ fail "directory.mode is file or remote" }}{{ end }}
{{- if and $v.files.s3.url (not $v.files.url) }}{{ fail "files.url is needed with files.s3.url" }}{{ end }}
{{- if and $v.ingress.enabled (not $v.ingress.host) }}{{ fail "ingress.host is needed with ingress.enabled" }}{{ end }}
{{- end }}
