{{/* Names */}}
{{- define "modelsure.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "modelsure.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{- define "modelsure.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "modelsure.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/* The components this release runs: [all] or [api ingest worker]. */}}
{{- define "modelsure.components" -}}
{{- if eq .Values.mode "all" }}all{{ else }}api ingest worker{{ end }}
{{- end }}

{{/* Labels */}}
{{- define "modelsure.selectorLabels" -}}
app.kubernetes.io/name: {{ include "modelsure.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "modelsure.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{ include "modelsure.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: modelsure
{{- end }}

{{/* Labels for one component; call with (dict "root" $ "component" "api"). */}}
{{- define "modelsure.componentLabels" -}}
{{ include "modelsure.labels" .root }}
app.kubernetes.io/component: {{ .component }}
{{- end }}

{{- define "modelsure.componentSelector" -}}
{{ include "modelsure.selectorLabels" .root }}
app.kubernetes.io/component: {{ .component }}
{{- end }}

{{/* The image reference: registry/repository, then @digest or :tag. */}}
{{- define "modelsure.image" -}}
{{- $repo := .Values.image.repository }}
{{- if .Values.image.registry }}{{ $repo = printf "%s/%s" (trimSuffix "/" .Values.image.registry) $repo }}{{ end }}
{{- if .Values.image.digest }}
{{- printf "%s@%s" $repo .Values.image.digest }}
{{- else }}
{{- printf "%s:%s" $repo (default .Chart.AppVersion .Values.image.tag) }}
{{- end }}
{{- end }}

{{/* Secret names and keys, resolving existing secrets over the chart's own. */}}
{{- define "modelsure.secretName" -}}
{{ include "modelsure.fullname" . }}
{{- end }}

{{- define "modelsure.adminTokenSecret" -}}
{{ default (include "modelsure.secretName" .) .Values.adminToken.existingSecret }}
{{- end }}

{{- define "modelsure.databaseSecret" -}}
{{ default (include "modelsure.secretName" .) .Values.database.existingSecret }}
{{- end }}

{{- define "modelsure.s3Secret" -}}
{{ default (include "modelsure.secretName" .) .Values.blobStore.s3.existingSecret }}
{{- end }}

{{- define "modelsure.hasS3Keys" -}}
{{- if or .Values.blobStore.s3.existingSecret .Values.blobStore.s3.accessKeyId }}true{{ end }}
{{- end }}

{{/* The blob folder when no bucket is set. */}}
{{- define "modelsure.blobUrl" -}}
{{- if .Values.blobStore.url }}{{ .Values.blobStore.url }}
{{- else if .Values.blobStore.persistence.existingClaim }}{{ .Values.blobStore.persistence.mountPath }}
{{- end }}
{{- end }}

{{/* Refuse combinations that cannot work, with a message that says what to change. */}}
{{- define "modelsure.validate" -}}
{{- if not (has .Values.mode (list "all" "split")) }}
{{- fail "mode must be 'all' or 'split'." }}
{{- end }}
{{- if not (has .Values.database.type (list "sqlite" "postgres")) }}
{{- fail "database.type must be 'sqlite' or 'postgres'." }}
{{- end }}
{{- if and (eq .Values.mode "split") (eq .Values.database.type "sqlite") }}
{{- fail "mode: split runs several pods, which cannot share SQLite. Set database.type: postgres with database.url or database.existingSecret, or use mode: all." }}
{{- end }}
{{- if and (eq .Values.database.type "postgres") (not .Values.database.url) (not .Values.database.existingSecret) }}
{{- fail "database.type is postgres: set database.url or database.existingSecret." }}
{{- end }}
{{- if and (eq .Values.mode "split") (not .Values.blobStore.url) (not .Values.blobStore.persistence.existingClaim) }}
{{- fail "mode: split needs a blob store every pod can reach: set blobStore.url (s3:// or gs://) or blobStore.persistence.existingClaim (a ReadWriteMany claim)." }}
{{- end }}
{{- if not (has (toString .Values.feed) (list "on" "off")) }}
{{- fail "feed must be \"on\" or \"off\" (quote it in YAML)." }}
{{- end }}
{{- end }}

{{/* The claim holding /data in mode: all, or empty for an emptyDir. */}}
{{- define "modelsure.dataPvcName" -}}
{{- if and (eq .Values.mode "all") .Values.persistence.enabled }}
{{- default (printf "%s-data" (include "modelsure.fullname" .)) .Values.persistence.existingClaim }}
{{- end }}
{{- end }}

{{/* Environment shared by every ModelSure container. */}}
{{- define "modelsure.env" -}}
- name: MODELSURE_ADMIN_TOKEN
  valueFrom:
    secretKeyRef:
      name: {{ include "modelsure.adminTokenSecret" . }}
      key: {{ .Values.adminToken.existingSecretKey }}
{{- if eq .Values.database.type "postgres" }}
- name: MODELSURE_DATABASE_URL
  valueFrom:
    secretKeyRef:
      name: {{ include "modelsure.databaseSecret" . }}
      key: {{ .Values.database.existingSecretKey }}
{{- end }}
{{- if include "modelsure.hasS3Keys" . }}
- name: AWS_ACCESS_KEY_ID
  valueFrom:
    secretKeyRef:
      name: {{ include "modelsure.s3Secret" . }}
      key: {{ .Values.blobStore.s3.accessKeyIdKey }}
- name: AWS_SECRET_ACCESS_KEY
  valueFrom:
    secretKeyRef:
      name: {{ include "modelsure.s3Secret" . }}
      key: {{ .Values.blobStore.s3.secretAccessKeyKey }}
{{- end }}
{{- with .Values.extraEnv }}
{{ toYaml . }}
{{- end }}
{{- end }}

{{- define "modelsure.envFrom" -}}
- configMapRef:
    name: {{ include "modelsure.fullname" . }}
{{- with .Values.extraEnvFrom }}
{{ toYaml . }}
{{- end }}
{{- end }}

{{/* Volumes every pod has: scratch space, data, blobs and config. */}}
{{- define "modelsure.volumes" -}}
- name: tmp
  emptyDir:
    sizeLimit: 256Mi
- name: data
{{- with include "modelsure.dataPvcName" . }}
  persistentVolumeClaim:
    claimName: {{ . }}
{{- else }}
  emptyDir:
    sizeLimit: 1Gi
{{- end }}
{{- if and (not .Values.blobStore.url) .Values.blobStore.persistence.existingClaim }}
- name: blobs
  persistentVolumeClaim:
    claimName: {{ .Values.blobStore.persistence.existingClaim }}
{{- end }}
{{- if .Values.config }}
- name: config
  configMap:
    name: {{ include "modelsure.fullname" . }}-config
    items:
      - key: modelsure.yaml
        path: modelsure.yaml
{{- end }}
{{- with .Values.extraVolumes }}
{{ toYaml . }}
{{- end }}
{{- end }}

{{- define "modelsure.volumeMounts" -}}
- name: tmp
  mountPath: /tmp
- name: data
  mountPath: /data
{{- if and (not .Values.blobStore.url) .Values.blobStore.persistence.existingClaim }}
- name: blobs
  mountPath: {{ .Values.blobStore.persistence.mountPath }}
{{- end }}
{{- if .Values.config }}
- name: config
  mountPath: /etc/modelsure
  readOnly: true
{{- end }}
{{- with .Values.extraVolumeMounts }}
{{ toYaml . }}
{{- end }}
{{- end }}
