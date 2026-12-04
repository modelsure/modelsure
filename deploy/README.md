# Deploying ModelSure

ModelSure runs anywhere a container or Python runs: a laptop, one virtual machine, or any Kubernetes cluster, including air-gapped ones. It only receives copies of your traffic, so it is never in your request path, and a short outage loses nothing your app needs.

## Choose a path

| Where | How | Database | Request text and benchmarks |
| --- | --- | --- | --- |
| Your laptop | [`uv` or `uvx`](#laptop) | SQLite (automatic) | a folder (automatic) |
| One machine, for a team | [Docker Compose](#one-machine-docker-compose) | SQLite on a volume | the same volume |
| One machine, production shape | [Compose with Postgres](#production-shape-on-one-machine) | Postgres | an S3-compatible bucket |
| Kubernetes, small | [Helm, `mode: all`](#kubernetes-helm) | SQLite on a PersistentVolume | the same volume |
| Kubernetes, production | [Helm, `mode: split`](#kubernetes-helm) on [GKE](#gke), [EKS](#eks), [AKS](#aks) or [on-premise](#on-premise) | Cloud SQL, RDS, Azure Database or your own Postgres | `gs://`, `s3://` (any S3-compatible store) or a ReadWriteMany volume |
| No internet at all | [Air-gapped](#air-gapped) | your Postgres | your object store or volume |

One image runs every role. `MODELSURE_MODE` picks it: `all` (app, API, ingest and a worker in one process), or `api`, `ingest` and `worker` on their own so each scales separately. The settings are the same everywhere; [`engine/README.md`](../engine/README.md#settings) lists them.

**Signing in.** ModelSure answers its own machine without a password. Anywhere else (a container, a cluster) set `MODELSURE_ADMIN_TOKEN` and open `http://<host>:4000/?token=<token>` once; the browser keeps a cookie for 30 days. Ingest keys are separate: create one per service with `modelsure keys create`.

## Laptop

```bash
cd engine
uv sync
uv run modelsure serve                    # app, API and ingest on http://127.0.0.1:4000
```

Once ModelSure is on PyPI this is `uvx modelsure serve`, with nothing to clone. Data lives in `~/.modelsure`.

## One machine: Docker Compose

From a clone of this repository:

```bash
cd deploy/compose
cp .env.example .env
sed -i.bak "s/^MODELSURE_ADMIN_TOKEN=.*/MODELSURE_ADMIN_TOKEN=$(openssl rand -hex 24)/" .env
docker compose up -d --build              # builds the image from this clone, then starts it
docker compose exec modelsure modelsure keys create --name my-service
```

Open `http://localhost:4000/?token=<the token in .env>`, and send traffic to `http://<this machine>:4000/ingest/v1/requests` with the key, or point an SDK at it with `MODELSURE_ENDPOINT=http://<this machine>:4000`. Everything lives in the `modelsure-data` volume. Once images are published, leave out `--build` and Compose pulls `ghcr.io/modelsure/modelsure` instead; set `MODELSURE_IMAGE` in `.env` to pin a version.

Ports are published on `127.0.0.1` only. To receive traffic from other machines set `MODELSURE_BIND=0.0.0.0` in `.env`, and put TLS in front (a load balancer, Caddy or nginx).

## Production shape on one machine

[`compose/compose.postgres.yaml`](compose/compose.postgres.yaml) runs api, ingest and worker as separate services on Postgres and an S3-compatible store (SeaweedFS), with schema upgrades and bucket creation as one-off steps:

```bash
cd deploy/compose
cp .env.example .env                      # set MODELSURE_ADMIN_TOKEN, POSTGRES_PASSWORD, S3_SECRET_KEY
docker compose -f compose.postgres.yaml up -d --build
docker compose -f compose.postgres.yaml exec api modelsure keys create --name my-service
docker compose -f compose.postgres.yaml up -d --scale worker=3     # more workers, more jobs at once
```

The app is on port 4000 and ingest on 4318. To use your own database or bucket, change `MODELSURE_DATABASE_URL`, `MODELSURE_BLOB_URL` and the `AWS_*` variables in the file and remove the services you no longer need.

## Kubernetes: Helm

The chart is in [`helm/modelsure`](helm/modelsure); its [README](helm/modelsure/README.md) covers every option. The defaults give one pod with SQLite on a 10 GiB volume:

```bash
helm install modelsure ./deploy/helm/modelsure --namespace modelsure --create-namespace
```

The notes printed after install give the next three commands: read the admin token, port-forward, create an ingest key. For production use `mode: split` with Postgres and a bucket; start from one of the example values files below.

### GKE

[`values-gke.yaml`](helm/modelsure/values-gke.yaml): Cloud SQL over private IP, Cloud Storage through Workload Identity, a GKE Ingress with a Google-managed certificate (a Gateway API route is in the file too). Replace `PROJECT`, `REGION` and the host name. One-time setup, assuming a VPC-native cluster with Workload Identity on:

```bash
PROJECT=my-project REGION=europe-west1 NAMESPACE=modelsure
gcloud storage buckets create gs://$PROJECT-modelsure --location=$REGION --uniform-bucket-level-access
gcloud iam service-accounts create modelsure --project=$PROJECT
gcloud storage buckets add-iam-policy-binding gs://$PROJECT-modelsure \
  --member=serviceAccount:modelsure@$PROJECT.iam.gserviceaccount.com --role=roles/storage.objectUser
gcloud iam service-accounts add-iam-policy-binding modelsure@$PROJECT.iam.gserviceaccount.com \
  --role=roles/iam.workloadIdentityUser --member="serviceAccount:$PROJECT.svc.id.goog[$NAMESPACE/modelsure]"
gcloud compute addresses create modelsure-ip --global
# Cloud SQL: a Postgres instance with private IP, then the database and user.
gcloud sql databases create modelsure --instance=INSTANCE
gcloud sql users create modelsure --instance=INSTANCE --password="$(openssl rand -hex 24)"

kubectl create namespace $NAMESPACE
kubectl -n $NAMESPACE create secret generic modelsure-db \
  --from-literal=database-url='postgresql://modelsure:PASSWORD@PRIVATE_IP:5432/modelsure?sslmode=require'
helm install modelsure ./deploy/helm/modelsure -n $NAMESPACE -f my-values-gke.yaml
```

The Kubernetes service account is named after the release (`modelsure` above); the Workload Identity binding must use the same name.

### EKS

[`values-eks.yaml`](helm/modelsure/values-eks.yaml): RDS, S3 through IAM roles for service accounts, and an Application Load Balancer (needs the AWS Load Balancer Controller). The role must trust the cluster's OIDC provider for `system:serviceaccount:<namespace>:modelsure` and allow `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` and `s3:ListBucket` on the bucket.

```bash
kubectl create namespace modelsure
kubectl -n modelsure create secret generic modelsure-db \
  --from-literal=database-url='postgresql://modelsure:PASSWORD@HOST.rds.amazonaws.com:5432/modelsure?sslmode=require'
helm install modelsure ./deploy/helm/modelsure -n modelsure -f my-values-eks.yaml
```

### AKS

[`values-aks.yaml`](helm/modelsure/values-aks.yaml): Azure Database for PostgreSQL, and an Azure Files ReadWriteMany volume as the blob folder (ModelSure speaks S3 and Cloud Storage, not Azure Blob Storage).

### On-premise

[`values-onprem.yaml`](helm/modelsure/values-onprem.yaml): images from your registry, your Postgres, any S3-compatible store (`blobStore.s3.endpoint`), the model feed off, and NetworkPolicies that allow only DNS, the database and the store. To try it without existing infrastructure, [`helm/examples`](helm/examples) has a small Postgres and object store that match the names in the file:

```bash
kubectl create namespace modelsure && kubectl config set-context --current --namespace modelsure
kubectl create secret generic modelsure-postgres --from-literal=password="$(openssl rand -hex 24)"
kubectl create secret generic modelsure-db --from-literal=database-url="postgresql://modelsure:$(kubectl get secret modelsure-postgres -o jsonpath='{.data.password}' | base64 -d)@modelsure-postgres:5432/modelsure"
kubectl create secret generic modelsure-s3 --from-literal=aws-access-key-id=modelsure --from-literal=aws-secret-access-key="$(openssl rand -hex 24)"
kubectl apply -f deploy/helm/examples/postgres.yaml -f deploy/helm/examples/objectstore.yaml
helm install modelsure ./deploy/helm/modelsure -f deploy/helm/modelsure/values-onprem.yaml \
  --set image.registry=registry.internal.example.com
```

## Air-gapped

On a machine with internet access, build (or pull) the image and package the chart, then carry `dist/airgap/` across:

```bash
make airgap-bundle                        # dist/airgap: modelsure-image.tar.gz, modelsure-<version>.tgz, SHA256SUMS
```

Inside the network, check the files, push the image to your registry and install from the package (`values-onprem.yaml` is in the bundle too):

```bash
cd airgap && shasum -a 256 -c SHA256SUMS
docker load < modelsure-image.tar.gz
docker tag modelsure:dev registry.internal.example.com/modelsure/modelsure:0.1.0a1
docker push registry.internal.example.com/modelsure/modelsure:0.1.0a1
helm install modelsure ./modelsure-0.1.0-alpha.1.tgz -f values-onprem.yaml \
  --set image.registry=registry.internal.example.com --set image.tag=0.1.0a1
```

With `feed: "off"` (`MODELSURE_FEED=off` outside Kubernetes) ModelSure uses the model feed bundled in the image and makes no calls out. Mirror `postgres:18.7` and `chrislusf/seaweedfs:3.97` too if you use the examples. Comparisons call only the model endpoints you configure, such as an in-house vLLM or LiteLLM server.

## Upgrades and backups

**Upgrade.** Compose: `docker compose pull && docker compose up -d` (or `make image` first when building locally); `compose.postgres.yaml` runs `modelsure db upgrade` before the new services start. Helm: `helm upgrade modelsure <chart> -f <your values>`; with Postgres a pre-upgrade Job runs `modelsure db upgrade` before pods roll. Migrations only move forward and are safe to run twice, so **back up before upgrading**.

**Back up.**

| What | How |
| --- | --- |
| SQLite | `docker compose exec modelsure python -c "import sqlite3; sqlite3.connect('/data/modelsure.db').backup(sqlite3.connect('/data/backup.db'))"`, then copy `/data/backup.db` and `/data/blobs` off the machine (`docker compose cp modelsure:/data/backup.db .`) |
| Postgres | your provider's automated backups, or `pg_dump --format=custom` |
| Bucket | object versioning, or a scheduled copy to a second bucket |

Restore by putting the database and blobs back and starting the same or a newer version.

## Sizing

These are **estimates** from the defaults (5% of request text kept, at most 200 per workload per day), not measurements of a production install.

| Traffic | Suggested setup | Resources |
| --- | --- | --- |
| Up to ~1 million requests a day | one machine or `mode: all` | 1 CPU, 1 GiB memory, 10 GiB disk |
| Up to ~20 million a day | `mode: split`: 2 ingest, 2 api, 1–2 workers | Postgres with 2 CPU and 4 GiB; ingest 0.5 CPU each |
| More | autoscale ingest on CPU; add workers for faster comparisons | size Postgres for the request count, not the text |

Request text is stored once per kept request (a few kilobytes each), and counts and spend are kept for every request as small rows. Comparisons mostly wait on model endpoints, so worker CPU stays low; `WORKER__CONCURRENCY` sets how many cases run at once.

## Releasing

[`.github/workflows/release.yml`](../.github/workflows/release.yml) runs on a `v*` tag that matches `engine/pyproject.toml` (for example `v0.1.0a1`). It always builds and checks the Python package, the multi-arch image and the chart; each publish step stays off until a repository variable turns it on:

| Variable | Publishes | One-time setup |
| --- | --- | --- |
| `PUBLISH_IMAGE=true` | `ghcr.io/<owner>/modelsure:<version>` (amd64, arm64) with SBOM and provenance, cosign keyless signature | none: uses `GITHUB_TOKEN`; make the package public after the first push |
| `PUBLISH_CHART=true` | `oci://ghcr.io/<owner>/charts/modelsure` | none |
| `PUBLISH_PYPI=true` | `modelsure` on PyPI | add a trusted publisher on PyPI for this repository, workflow `release.yml`, environment `pypi` |
| `PUBLISH_NPM=true` | `modelsure` (`sdk/js`) on npm with provenance | add a trusted publisher on npm for `release.yml`, or an `NPM_TOKEN` secret |

Verify a published image with `cosign verify ghcr.io/<owner>/modelsure:<version> --certificate-identity-regexp 'https://github.com/<owner>/modelsure/' --certificate-oidc-issuer https://token.actions.githubusercontent.com`.

## The demo site

```bash
make demo-site                            # dist/demo-site: the app on built-in example data, no server
```

The folder is a static site for `demo.modelsure.dev`: upload it to any static host. It includes `404.html` and `_redirects` so links into the app work on GitHub Pages, Netlify and Cloudflare Pages.

## Checking a change

```bash
make chart-lint                           # helm lint, helm template + kubeconform for every values file
make smoke                                # image, then both compose files end to end (needs Docker)
make helm-e2e                             # minimal and air-gapped style installs on kind (needs Docker, kind)
```

## What is here

| Path | What it is |
| --- | --- |
| [`../Dockerfile`](../Dockerfile) | The image: app built with Node, engine installed with uv, slim non-root runtime with tini |
| [`docker/healthcheck.py`](docker/healthcheck.py) | The image's health check, for every mode |
| [`compose/`](compose) | `compose.yaml` (one container), `compose.postgres.yaml` (production shape), `.env.example` |
| [`helm/modelsure/`](helm/modelsure) | The Helm chart and example values for GKE, EKS, AKS, on-premise and a minimal install |
| [`helm/examples/`](helm/examples) | A small Postgres and object store for trying split mode in a cluster |
| [`test/`](test) | `smoke.sh` and `helm-e2e.sh`, the end-to-end checks behind `make smoke` and `make helm-e2e` |
