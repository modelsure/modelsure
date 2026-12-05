# ModelSure Helm chart

Runs ModelSure on Kubernetes: GKE, EKS, AKS, or your own cluster, including air-gapped ones. One pod with SQLite for a small team, or separate api, ingest and worker Deployments on Postgres and an object store for production.

> Status: rendered and schema-checked for every example values file (`make chart-lint`), and `make helm-e2e` installs it on a local kind cluster (needs Docker; not run since the latest changes). A first real install on GKE, EKS or AKS is still pending: if you do one, please say how it went in an issue.

## Install

```bash
helm install modelsure ./deploy/helm/modelsure            # one pod, SQLite on a 10 GiB volume
```

The notes printed after install give the next commands: how to read the admin token, open the app and create an ingest key. Once the chart is published:

```bash
helm install modelsure oci://ghcr.io/modelsure/charts/modelsure --version 0.1.0-alpha.1
```

## Pick a starting point

| File | For |
| --- | --- |
| [`values-minimal.yaml`](values-minimal.yaml) | Trying it out: one pod, SQLite, port-forward |
| [`values-gke.yaml`](values-gke.yaml) | GKE: Cloud SQL, Cloud Storage, Workload Identity, managed certificate |
| [`values-eks.yaml`](values-eks.yaml) | EKS: RDS, S3, IAM roles for service accounts, ALB |
| [`values-aks.yaml`](values-aks.yaml) | AKS: Azure Database for PostgreSQL, Azure Files |
| [`values-onprem.yaml`](values-onprem.yaml) | On-premise and air-gapped: private registry, S3-compatible store, feed off, egress locked down |

Each file says what to create before installing. Copy it, replace the placeholders, and pass it with `-f`.

## What it installs

| Resource | When |
| --- | --- |
| Deployment `<release>-all` with a PersistentVolumeClaim | `mode: all` (default) |
| Deployments `<release>-api`, `-ingest`, `-worker` | `mode: split` |
| Services for the app (port 4000) and ingest (port 4318) | always |
| Ingress or Gateway API HTTPRoute: `/ingest` to ingest, the rest to the app | `ingress.enabled`, `httpRoute.enabled` |
| HorizontalPodAutoscalers for api and ingest | `*.autoscaling.enabled` |
| PodDisruptionBudgets | `mode: split` |
| Job running `modelsure db upgrade` before each upgrade | Postgres |
| ConfigMaps (settings, and `modelsure.yaml` built from `config:`), Secret (admin token, database URL, S3 keys), ServiceAccount | always |
| ExternalSecret | `externalSecret.enabled` |
| NetworkPolicies | `networkPolicy.enabled` |

Pods run as user 10001 with a read-only root filesystem, no capabilities and the runtime's seccomp profile; ModelSure writes only to `/data` and `/tmp`. Every setting is described in [`values.yaml`](values.yaml), and [`values.schema.json`](values.schema.json) rejects typos and impossible combinations before anything is applied.

## Secrets

Three ways, which can be mixed:

- **Let the chart hold them.** Set `database.url` or `blobStore.s3.accessKeyId`; leave `adminToken.value` empty and a token is generated once and kept across upgrades.
- **Your own Secret.** Set `adminToken.existingSecret`, `database.existingSecret` or `blobStore.s3.existingSecret` (keys `admin-token`, `database-url`, `aws-access-key-id`, `aws-secret-access-key`, all renameable).
- **External Secrets Operator.** Set `externalSecret.enabled` with a `secretStoreRef` and the keys to fetch; it writes `<fullname>-external` (`modelsure-external` for a release named `modelsure`), which you name in the `existingSecret` fields.

Where to call models, and the AI judge, go under `config:` (the same keys as `modelsure.yaml`; [`values-gke.yaml`](values-gke.yaml) and [`values-onprem.yaml`](values-onprem.yaml) show a LiteLLM proxy and a vLLM server). Their keys go in a Secret of your own, passed with `extraEnv` (one key) or `extraEnvFrom` (all of them), under the variable names `api_key_env` gives.

## Upgrades

`helm upgrade` runs `modelsure db upgrade` as a pre-upgrade Job when the database is Postgres, then rolls the pods. With SQLite the single pod upgrades its own database on start. Migrations only move forward: take a database backup first (see [`deploy/README.md`](../../README.md#upgrades-and-backups)).

A step-by-step GKE install, and installs with no internet access, are in [`deploy/README.md`](../../README.md).

## Develop

```bash
make chart-lint      # helm lint --strict, then helm template + kubeconform for every values file
make helm-e2e        # install, test, upgrade and uninstall on a throwaway kind cluster
```
