# Deploying ModelSure

ModelSure runs anywhere a container or Python runs: a laptop, one virtual machine, or any Kubernetes cluster, including air-gapped ones. It only receives copies of your traffic, so it is never in your request path, and a short outage loses nothing your app needs.

## Choose a path

| Where | How | Database | Request text and benchmarks |
| --- | --- | --- | --- |
| Your laptop | [`uvx modelsure`](#laptop) | SQLite (automatic) | a folder (automatic) |
| One machine, for a team | [Docker Compose](#one-machine-docker-compose) | SQLite on a volume | the same volume |
| One machine, production shape | [Compose with Postgres](#production-shape-on-one-machine) | Postgres | an S3-compatible bucket |
| Kubernetes, small | [Helm, `mode: all`](#kubernetes-helm) | SQLite on a PersistentVolume | the same volume |
| Google Cloud | [GKE with Helm, step by step](#gke-with-helm-step-by-step) | Cloud SQL | Cloud Storage |
| Other Kubernetes | [Helm, `mode: split`](#kubernetes-helm) on [EKS](#eks), [AKS](#aks) or [on-premise](#on-premise) | RDS, Azure Database or your own Postgres | `s3://` (any S3-compatible store) or a ReadWriteMany volume |
| No internet at all | [Air-gapped](#air-gapped), with Helm or a plain Python install | your Postgres, or SQLite | your object store or a folder |

One image runs every role. `MODELSURE_MODE` picks it: `all` (app, API, ingest and a worker in one process), or `api`, `ingest` and `worker` on their own so each scales separately. The settings are the same everywhere; [`engine/README.md`](../engine/README.md#settings) lists them.

**What has been run.** The laptop route, the offline Python install from the wheelhouse, the feed import and the other `modelsure` commands on this page have been run on a machine, outside containers. The image, Compose and kind checks (`make smoke`, `make helm-e2e`) need Docker and have not been run since the latest changes. The Helm chart is checked on every change with `helm lint` and `kubeconform` (`make chart-lint`). The steps for GKE, EKS and AKS are rendered and schema-checked but have not yet been run on a real cluster: if one fails for you, please [open an issue](https://github.com/modelsure/modelsure/issues).

**Signing in.** ModelSure answers its own machine without a password. Anywhere else (a container, a cluster) set `MODELSURE_ADMIN_TOKEN` and open `http://<host>:4000/?token=<token>` once; the browser keeps a cookie for 30 days. Ingest keys are separate: create one per service that sends traffic with `modelsure keys create`.

**Calling models.** Comparisons call the endpoints listed in `modelsure.yaml` (any OpenAI-compatible endpoint, such as a LiteLLM proxy or vLLM); there is no default. Each deployment below says where the file goes.

## Laptop

With [uv](https://docs.astral.sh/uv/) installed:

```bash
uvx modelsure serve                            # app and API on http://localhost:4000, ingest on :4318
```

Or from a clone of this repository, with uv, Node 24 and pnpm 10:

```bash
pnpm install && node scripts/build-app.mjs     # build the web app into the Python package, once
cd engine && uv sync --all-extras
uv run modelsure serve                         # app and API on http://localhost:4000, ingest on :4318
```

Data lives in `~/.modelsure`, and `modelsure.yaml` is read from the folder you start in.

## One machine: Docker Compose

From a clone of this repository:

```bash
cd deploy/compose
cp .env.example .env
sed -i.bak "s/^MODELSURE_ADMIN_TOKEN=.*/MODELSURE_ADMIN_TOKEN=$(openssl rand -hex 24)/" .env
docker compose up -d --build              # builds the image from this clone, then starts it
docker compose exec modelsure modelsure keys create --name my-service
```

Open `http://localhost:4000/?token=<the token in .env>`, and send traffic to `http://<this machine>:4000/ingest/v1/...` with the key, or point an SDK at it with `MODELSURE_ENDPOINT=http://<this machine>:4000`. Everything lives in the `modelsure-data` volume. Once images are published, leave out `--build` and Compose pulls `ghcr.io/modelsure/modelsure` instead; set `MODELSURE_IMAGE` in `.env` to pin a version.

To call models, put your `modelsure.yaml` in the volume, add the keys it names (`api_key_env`) to `.env`, and restart:

```bash
docker compose exec -T modelsure sh -c 'cat > /data/modelsure.yaml' < modelsure.yaml
docker compose up -d --force-recreate     # restarts with the file and the new .env
```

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

The app is on port 4000 and ingest on 4318. To use your own database or bucket, change `MODELSURE_DATABASE_URL`, `MODELSURE_BLOB_URL` and the `AWS_*` variables in the file and remove the services you no longer need. Here `/data` is scratch space, so give the services `modelsure.yaml` as a read-only file instead: add `- ./modelsure.yaml:/etc/modelsure/modelsure.yaml:ro` under `volumes:` and `MODELSURE_CONFIG: /etc/modelsure/modelsure.yaml` under `environment:` in the file's shared `x-modelsure` block.

## Kubernetes: Helm

The chart is in [`helm/modelsure`](helm/modelsure); its [README](helm/modelsure/README.md) covers every option. The defaults give one pod with SQLite on a 10 GiB volume:

```bash
helm install modelsure ./deploy/helm/modelsure --namespace modelsure --create-namespace
```

The notes printed after install give the next three commands: read the admin token, port-forward, create an ingest key. Model endpoints and judges go under `config:` in your values file, and the keys they name in a Secret passed with `extraEnv` or `extraEnvFrom`. For production use `mode: split` with Postgres and a bucket; start from one of the example values files below.

## GKE with Helm, step by step

This installs ModelSure on Google Kubernetes Engine in split mode: Cloud SQL for PostgreSQL over a private IP, Cloud Storage for request text through Workload Identity, the image in your own Artifact Registry (built by Cloud Build, so you need no Docker), and an HTTPS address with a Google-managed certificate. It uses [`values-gke.yaml`](helm/modelsure/values-gke.yaml). Plan on about 45 minutes, most of it waiting for Cloud SQL and the certificate.

> Rendered and schema-checked (`make chart-lint`); the first real install is still to come. After step 9, `helm test modelsure -n modelsure` is the one command that tells you it works.

You need the [gcloud CLI](https://cloud.google.com/sdk/docs/install), `kubectl`, `helm` 3.14 or newer and `openssl`, a project with billing, and a DNS name you control. Run every step from the root of a clone of this repository, in one terminal: later steps use the variables set earlier.

**1. Settings.** Replace the three values in capitals.

```bash
export PROJECT=YOUR_PROJECT_ID
export REGION=europe-west1                   # any region with GKE and Cloud SQL
export HOST=modelsure.example.com            # the name people and your LiteLLM proxy will use
export NAMESPACE=modelsure
gcloud config set project $PROJECT
gcloud services enable container.googleapis.com sqladmin.googleapis.com servicenetworking.googleapis.com \
  artifactregistry.googleapis.com cloudbuild.googleapis.com compute.googleapis.com iamcredentials.googleapis.com
```

**2. A cluster.** Skip this if you have one: it must be VPC-native with Workload Identity on (Autopilot clusters are both; for Standard, create it with `--workload-pool=$PROJECT.svc.id.goog`), on the `default` network or the one you name in step 4.

```bash
gcloud container clusters create-auto modelsure --region=$REGION
gcloud container clusters get-credentials modelsure --region=$REGION
```

**3. The image.** Until ModelSure publishes images, build this clone's image in your project. Cloud Build reads the `Dockerfile` at the root and takes about ten minutes.

```bash
gcloud artifacts repositories create modelsure --repository-format=docker --location=$REGION
gcloud builds submit --tag=$REGION-docker.pkg.dev/$PROJECT/modelsure/modelsure:0.1.0a1 --machine-type=e2-highcpu-8 .
PROJECT_NUMBER=$(gcloud projects describe $PROJECT --format='value(projectNumber)')
gcloud artifacts repositories add-iam-policy-binding modelsure --location=$REGION \
  --member=serviceAccount:$PROJECT_NUMBER-compute@developer.gserviceaccount.com --role=roles/artifactregistry.reader
```

The last command lets the cluster's nodes pull the image; it is harmless if they already can.

**4. Postgres on Cloud SQL, private IP only.** The first two commands give the network a private range for Google services; skip them if it already has one. The instance takes about ten minutes.

```bash
gcloud compute addresses create google-managed-services-default --global --purpose=VPC_PEERING \
  --prefix-length=16 --network=default
gcloud services vpc-peerings connect --service=servicenetworking.googleapis.com \
  --ranges=google-managed-services-default --network=default
gcloud sql instances create modelsure --database-version=POSTGRES_17 --edition=ENTERPRISE \
  --tier=db-custom-1-3840 --region=$REGION --network=default --no-assign-ip \
  --ssl-mode=ENCRYPTED_ONLY --backup-start-time=02:00
gcloud sql databases create modelsure --instance=modelsure
export DB_PASSWORD=$(openssl rand -hex 24)
gcloud sql users create modelsure --instance=modelsure --password="$DB_PASSWORD"
export DB_IP=$(gcloud sql instances describe modelsure --format='value(ipAddresses[0].ipAddress)')
```

The chart also works through the Cloud SQL Auth Proxy instead of a private IP; the commented block at the end of `values-gke.yaml` shows how.

**5. A bucket, and the identity that reads it.** ModelSure's pods act as the Google service account `modelsure`, through the Kubernetes service account the chart creates (named after the release, `modelsure`).

```bash
gcloud storage buckets create gs://$PROJECT-modelsure --location=$REGION \
  --uniform-bucket-level-access --public-access-prevention
gcloud iam service-accounts create modelsure --display-name=ModelSure
gcloud storage buckets add-iam-policy-binding gs://$PROJECT-modelsure \
  --member=serviceAccount:modelsure@$PROJECT.iam.gserviceaccount.com --role=roles/storage.objectUser
gcloud iam service-accounts add-iam-policy-binding modelsure@$PROJECT.iam.gserviceaccount.com \
  --role=roles/iam.workloadIdentityUser --member="serviceAccount:$PROJECT.svc.id.goog[$NAMESPACE/modelsure]"
```

To import past LiteLLM logs from another bucket later, let the same account read it: `gcloud storage buckets add-iam-policy-binding gs://YOUR_LOG_BUCKET --member=serviceAccount:modelsure@$PROJECT.iam.gserviceaccount.com --role=roles/storage.objectViewer`.

**6. An address and a name.** Reserve a global IP, then point an A record for `$HOST` at the address the second command prints, wherever your DNS lives. The certificate in step 9 is issued only once that record resolves.

```bash
gcloud compute addresses create modelsure-ip --global
gcloud compute addresses describe modelsure-ip --global --format='value(address)'
```

**7. The namespace and its Secrets.** The database URL, and the key ModelSure uses to call models through your LiteLLM proxy (its master key or a virtual key):

```bash
kubectl create namespace $NAMESPACE
kubectl -n $NAMESPACE create secret generic modelsure-db \
  --from-literal=database-url="postgresql://modelsure:$DB_PASSWORD@$DB_IP:5432/modelsure?sslmode=require"
kubectl -n $NAMESPACE create secret generic litellm --from-literal=master-key="YOUR_LITELLM_KEY"
```

**8. Your values file.** Fill in the placeholders, then open `my-values.yaml` and set `config.endpoints[0].base_url` to your LiteLLM proxy's address as the cluster sees it (the file assumes `http://litellm.litellm.svc.cluster.local:4000/v1`, a proxy in the same cluster). To choose the AI judge yourself, add a `judge:` block there as in [`engine/README.md`](../engine/README.md).

```bash
cp deploy/helm/modelsure/values-gke.yaml my-values.yaml
sed -i.bak -e "s/PROJECT/$PROJECT/g" -e "s/REGION/$REGION/g" -e "s/modelsure.example.com/$HOST/g" my-values.yaml
```

**9. Install, and check it.**

```bash
helm install modelsure ./deploy/helm/modelsure -n $NAMESPACE -f my-values.yaml
kubectl -n $NAMESPACE rollout status deployment/modelsure-api --timeout=10m
helm test modelsure -n $NAMESPACE
```

On Autopilot the first pods can take a few minutes while nodes are added. `helm test` checks that the app answers through its Service.

**10. Open the app.** Read the admin token, then open `https://$HOST/?token=<token>` once.

```bash
kubectl -n $NAMESPACE get secret modelsure -o jsonpath='{.data.admin-token}' | base64 -d; echo
kubectl -n $NAMESPACE get managedcertificate modelsure     # Active once the certificate is issued
```

The certificate can take up to an hour after the DNS record resolves. Until then, use the app through a port-forward: `kubectl -n $NAMESPACE port-forward service/modelsure-api 4000:4000`, then `http://localhost:4000/?token=<token>`.

**11. Send LiteLLM traffic.** Create an ingest key, then in the proxy's `config.yaml` add `"generic_api"` to `litellm_settings.callbacks` (keep the callbacks you have) and give the proxy these two environment variables:

```bash
kubectl -n $NAMESPACE exec deployment/modelsure-api -- modelsure keys create --name litellm-proxy
```

```bash
GENERIC_LOGGER_ENDPOINT="https://modelsure.example.com/ingest/v1/litellm"
GENERIC_LOGGER_HEADERS="Authorization=Bearer <the ingest key>"
```

A proxy in the same cluster can skip the load balancer: `http://modelsure-ingest.modelsure.svc.cluster.local:4318/ingest/v1/litellm`. Check the key and address with `curl -s https://$HOST/ingest/v1/ping -H "Authorization: Bearer <the ingest key>"`, which answers `{"ok":true,...}`. To start from past traffic too, import the proxy's log bucket from inside the cluster (after the `objectViewer` grant in step 5):

```bash
kubectl -n $NAMESPACE exec deployment/modelsure-api -- modelsure import gs://YOUR_LOG_BUCKET/litellm/
```

SDKs and OpenTelemetry exporters use `MODELSURE_ENDPOINT=https://$HOST` (the SDKs add `/ingest/v1/...` themselves); an OTLP exporter needs the full `https://$HOST/ingest/v1/traces`, because the load balancer sends only `/ingest` to the ingest pods.

**Upgrade.** Build the new version's image as in step 3 with its tag, take a backup, then upgrade; a Job runs `modelsure db upgrade` before the pods roll.

```bash
gcloud sql backups create --instance=modelsure
helm upgrade modelsure ./deploy/helm/modelsure -n $NAMESPACE -f my-values.yaml --set image.tag=NEW_VERSION
```

**Back up.** Cloud SQL takes a daily backup (`--backup-start-time` in step 4) and `gcloud sql backups create` takes one on demand. Request text in the bucket is kept for the retention you chose and is not needed to restore results.

**Uninstall.** The first two commands remove ModelSure from the cluster. The rest delete the data and the resources made above, permanently: run them only if you mean to.

```bash
helm uninstall modelsure -n $NAMESPACE
kubectl delete namespace $NAMESPACE
gcloud sql instances delete modelsure
gcloud storage rm --recursive gs://$PROJECT-modelsure
gcloud compute addresses delete modelsure-ip --global
gcloud iam service-accounts delete modelsure@$PROJECT.iam.gserviceaccount.com
gcloud artifacts repositories delete modelsure --location=$REGION
```

## EKS

[`values-eks.yaml`](helm/modelsure/values-eks.yaml): RDS, S3 through IAM roles for service accounts, and an Application Load Balancer (needs the AWS Load Balancer Controller). The role must trust the cluster's OIDC provider for `system:serviceaccount:modelsure:modelsure` and allow `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` and `s3:ListBucket` on the bucket. Rendered and schema-checked; not yet installed on a real cluster.

```bash
kubectl create namespace modelsure
kubectl -n modelsure create secret generic modelsure-db \
  --from-literal=database-url='postgresql://modelsure:PASSWORD@HOST.rds.amazonaws.com:5432/modelsure?sslmode=require'
cp deploy/helm/modelsure/values-eks.yaml my-values-eks.yaml        # then replace its placeholders
helm install modelsure ./deploy/helm/modelsure -n modelsure -f my-values-eks.yaml
helm test modelsure -n modelsure
```

## AKS

[`values-aks.yaml`](helm/modelsure/values-aks.yaml): Azure Database for PostgreSQL, and an Azure Files ReadWriteMany volume as the blob folder (ModelSure speaks S3 and Cloud Storage, not Azure Blob Storage). The file lists the Secret and the claim to create first. Rendered and schema-checked; not yet installed on a real cluster.

## On-premise

[`values-onprem.yaml`](helm/modelsure/values-onprem.yaml): images from your registry, your Postgres, any S3-compatible store (`blobStore.s3.endpoint`), an in-house vLLM server as the model endpoint with open-weight judges, the model feed off, and NetworkPolicies that allow only DNS, the database, the store and the model endpoint. To try it without existing infrastructure, [`helm/examples`](helm/examples) has a small Postgres and object store that match the names in the file:

```bash
kubectl create namespace modelsure && kubectl config set-context --current --namespace modelsure
kubectl create secret generic modelsure-postgres --from-literal=password="$(openssl rand -hex 24)"
kubectl create secret generic modelsure-db --from-literal=database-url="postgresql://modelsure:$(kubectl get secret modelsure-postgres -o jsonpath='{.data.password}' | base64 -d)@modelsure-postgres:5432/modelsure"
kubectl create secret generic modelsure-s3 --from-literal=aws-access-key-id=modelsure --from-literal=aws-secret-access-key="$(openssl rand -hex 24)"
kubectl apply -f deploy/helm/examples/postgres.yaml -f deploy/helm/examples/objectstore.yaml
helm install modelsure ./deploy/helm/modelsure -f deploy/helm/modelsure/values-onprem.yaml \
  --set image.registry=registry.internal.example.com
```

Edit `config:` in the values file first so it names your model server and the models it serves, and the last egress rule so it reaches it.

## Air-gapped

Everything is prepared on a machine with internet access and carried across as one folder. Inside the network nothing calls out: the model feed is off and comparisons call only the endpoints you configure.

**On the connected machine,** from a clone of this repository with Docker, uv, Node 24, pnpm and helm:

```bash
make airgap-bundle
```

`dist/airgap/` then holds:

| File | What it is |
| --- | --- |
| `modelsure-image.tar.gz` | The image (`modelsure:dev`), for a registry inside the network |
| `modelsure-0.1.0-alpha.1.tgz` | The Helm chart |
| `values-onprem.yaml` | The values file to start from |
| `examples/postgres.yaml`, `examples/objectstore.yaml` | A small Postgres and object store, for trying it out |
| `wheelhouse/` | Every Python wheel for a plain install, for Linux x86_64 and aarch64 and Python 3.11 to 3.13, with `requirements.txt` |
| `SHA256SUMS` | Checksums of everything above |

Without Docker, `make wheelhouse` makes the `wheelhouse/` folder alone (`WHEEL_PYTHONS`, `WHEEL_ARCHES` and `WHEEL_EXTRAS` change what it downloads). If you use the examples, also save `postgres:18.7` and `chrislusf/seaweedfs:3.97` with `docker save` and carry them across.

**Inside the network,** in the copied folder, check nothing changed on the way:

```bash
cd airgap                                    # the dist/airgap folder, copied across
shasum -a 256 -c SHA256SUMS                  # or: sha256sum -c SHA256SUMS
```

The checksums were made on the same machine as the files, so they show the files arrived intact, not who built them. To be sure of the origin, build the bundle yourself from a reviewed commit; once ModelSure publishes signed images, verify the image's signature with `cosign verify` on the connected side (it needs internet), then install by its digest (`image.digest` in the values file).

**With Kubernetes,** push the image to your registry with Docker:

```bash
docker load < modelsure-image.tar.gz
docker tag modelsure:dev registry.internal.example.com/modelsure/modelsure:0.1.0a1
docker push registry.internal.example.com/modelsure/modelsure:0.1.0a1
```

or, with no Docker inside the network, with skopeo:

```bash
gunzip -k modelsure-image.tar.gz
skopeo copy docker-archive:modelsure-image.tar docker://registry.internal.example.com/modelsure/modelsure:0.1.0a1
```

Create the namespace and the two Secrets the values file names, edit `values-onprem.yaml` (the registry, `config:` for your model server and judges, and the egress rule that reaches it), and install from the packaged chart:

```bash
kubectl create namespace modelsure
kubectl -n modelsure create secret generic modelsure-db \
  --from-literal=database-url='postgresql://modelsure:PASSWORD@DB_HOST:5432/modelsure'
kubectl -n modelsure create secret generic modelsure-s3 \
  --from-literal=aws-access-key-id=KEY --from-literal=aws-secret-access-key=SECRET
helm install modelsure ./modelsure-0.1.0-alpha.1.tgz -n modelsure -f values-onprem.yaml
helm test modelsure -n modelsure
```

To try it with the examples instead of your own database and store, follow [On-premise](#on-premise) with `examples/*.yaml` from the bundle, after changing their `image:` lines to your registry.

**Without Kubernetes,** install from the wheelhouse on any Linux machine with Python 3.11 to 3.13:

```bash
python3 -m venv /opt/modelsure
/opt/modelsure/bin/pip install --no-index --find-links wheelhouse 'modelsure[postgres,s3]'
MODELSURE_FEED=off /opt/modelsure/bin/modelsure serve
```

**Updating the model feed without internet.** The feed (models, prices and retirement dates) bundled in each version is used as it is. To bring a newer one in, copy a signed `models.json` and `models.json.sig` across (from `https://modelsure.dev/feed/v1/` once it is published, or from a newer ModelSure release) and import it; the signature is checked against the keys pinned in the package, and a file that fails is refused.

```bash
MODELSURE_FEED=off modelsure feed import models.json
MODELSURE_FEED=off modelsure feed status
```

On Kubernetes each pod has its own data folder, so give every pod the file instead: `kubectl -n modelsure create configmap modelsure-feed --from-file=models.json --from-file=models.json.sig`, then in the values file

```yaml
extraVolumes: [{name: feed, configMap: {name: modelsure-feed}}]
extraVolumeMounts: [{name: feed, mountPath: /etc/modelsure-feed, readOnly: true}]
extraEnv: [{name: MODELSURE_FEED, value: "file:///etc/modelsure-feed/models.json"}]
```

and `helm upgrade`. A file source still has its signature checked, and an older or unsigned file is ignored in favour of the bundled copy.

## Upgrades and backups

**Upgrade.** Compose: `docker compose pull && docker compose up -d` (or `make image` first when building locally); `compose.postgres.yaml` runs `modelsure db upgrade` before the new services start. Helm: `helm upgrade modelsure <chart> -f <your values>`; with Postgres a pre-upgrade Job runs `modelsure db upgrade` before pods roll. Migrations only move forward and are safe to run twice, so **back up before upgrading**.

**Back up.**

| What | How |
| --- | --- |
| SQLite | `docker compose exec modelsure python -c "import sqlite3; sqlite3.connect('/data/modelsure.db').backup(sqlite3.connect('/data/backup.db'))"`, then copy `/data/backup.db` and `/data/blobs` off the machine (`docker compose cp modelsure:/data/backup.db .`) |
| Postgres | your provider's automated backups, or `pg_dump --format=custom` |
| Bucket | object versioning, or a scheduled copy to a second bucket |

Restore by putting the database and blobs back and starting the same or a newer version.

**Uninstall.** Compose: `docker compose down` keeps the data volume; `docker compose down --volumes` deletes it. Helm: `helm uninstall modelsure -n modelsure` leaves PersistentVolumeClaims, your database and your bucket in place.

## Sizing

These are **estimates** from the defaults (5% of request text kept, at most 200 per workload per day), not measurements of a production install.

| Traffic | Suggested setup | Resources |
| --- | --- | --- |
| Up to ~1 million requests a day | one machine or `mode: all` | 1 CPU, 1 GiB memory, 10 GiB disk |
| Up to ~20 million a day | `mode: split`: 2 ingest, 2 api, 1–2 workers | Postgres with 2 CPU and 4 GiB; ingest 0.5 CPU each |
| More | autoscale ingest on CPU; add workers for faster comparisons | size Postgres for the request count, not the text |

Request text is stored once per kept request (a few kilobytes each), and counts and spend are kept for every request as small rows. Comparisons mostly wait on model endpoints, so worker CPU stays low; `MODELSURE_WORKER__CONCURRENCY` sets how many jobs one worker runs at once.

## Releasing

[`.github/workflows/release.yml`](../.github/workflows/release.yml) runs on a `v*` tag that matches `engine/pyproject.toml` (for example `v0.1.0a1`). It always builds and checks the Python package, the multi-arch image and the chart; each publish step stays off until a repository variable turns it on (Settings, Secrets and variables, Actions, Variables):

| Variable | Publishes | One-time setup |
| --- | --- | --- |
| `PUBLISH_IMAGE=true` | `ghcr.io/<owner>/modelsure:<version>` (amd64, arm64) with SBOM and provenance, cosign keyless signature | none: uses `GITHUB_TOKEN`; make the package public after the first push |
| `PUBLISH_CHART=true` | `oci://ghcr.io/<owner>/charts/modelsure` | none |
| `PUBLISH_PYPI=true` | `modelsure` on PyPI | add a trusted publisher on PyPI for this repository, workflow `release.yml`, environment `pypi` |
| `PUBLISH_NPM=true` | `modelsure` (`sdk/js`) on npm with provenance | add a trusted publisher on npm for `release.yml`, or an `NPM_TOKEN` secret |
| `IMAGE_REPOSITORIES` (with `GCP_WORKLOAD_IDENTITY_PROVIDER` and `IMAGE_PUSH_SERVICE_ACCOUNT`) | the same image, copied to each Artifact Registry repository listed (space-separated, for example `us-east4-docker.pkg.dev/<project>/modelsure/modelsure`) | the GitHub identities from ModelSure Cloud's infrastructure; needs `PUBLISH_IMAGE=true` too |

Verify a published image with `cosign verify ghcr.io/<owner>/modelsure:<version> --certificate-identity-regexp 'https://github.com/<owner>/modelsure/' --certificate-oidc-issuer https://token.actions.githubusercontent.com`.

## The demo site

```bash
make demo-site                            # dist/demo-site: the app on built-in example data, no server
```

The folder is a static site for `demo.modelsure.dev`: upload it to any static host. It includes `404.html` and `_redirects` so links into the app work on GitHub Pages, Netlify and Cloudflare Pages. [`.github/workflows/demo-site.yml`](../.github/workflows/demo-site.yml) builds it on every change to `main` and, once `DEMO_BUCKET` and the other variables it lists are set, publishes it to Cloud Storage.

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
