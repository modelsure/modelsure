# The handful of commands a contributor needs. `make` on its own lists them.

SHELL := /bin/bash
.SHELLFLAGS := -eu -o pipefail -c
.DEFAULT_GOAL := help

VERSION   := $(shell sed -n 's/^version = "\(.*\)"/\1/p' engine/pyproject.toml)
IMAGE     ?= modelsure:dev
PLATFORMS ?= linux/amd64,linux/arm64
CHART     := deploy/helm/modelsure
HELM        ?= helm
KUBECONFORM ?= kubeconform
CRD_SCHEMAS := https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json

# Without buildx, `docker build` refuses to run with BuildKit on; the Dockerfile works either way.
DOCKER_BUILD := $(if $(shell docker buildx version 2>/dev/null),docker buildx build --load,DOCKER_BUILDKIT=0 docker build)

.PHONY: help
help: ## List the commands
	@awk 'BEGIN {FS = ":.*## "} /^[a-z0-9-]+:.*## / {printf "  \033[1m%-16s\033[0m %s\n", $$1, $$2}' $(MAKEFILE_LIST)

.PHONY: install
install: ## Install the engine and the JavaScript workspace
	cd engine && uv sync --all-extras
	pnpm install --frozen-lockfile

.PHONY: lint
lint: ## Lint and type-check everything
	cd engine && uv run ruff check . && uv run ruff format --check . && uv run mypy
	pnpm lint && pnpm typecheck

.PHONY: test
test: ## Run every test suite
	cd engine && uv run pytest
	pnpm test

.PHONY: app
app: ## Build the web app into the Python package
	node scripts/build-app.mjs

.PHONY: dist
dist: app ## Build the Python wheel and sdist, with the web app inside, into engine/dist
	cd engine && rm -rf dist && uv build

.PHONY: image
image: ## Build the container image for this machine (IMAGE=modelsure:dev)
	$(DOCKER_BUILD) -t $(IMAGE) \
	  --build-arg VERSION=$(VERSION) \
	  --build-arg REVISION=$$(git rev-parse --short HEAD 2>/dev/null || echo unknown) \
	  --build-arg CREATED=$$(date -u +%Y-%m-%dT%H:%M:%SZ) .
	@docker image ls $(IMAGE)

.PHONY: image-multiarch
image-multiarch: ## Build for amd64 and arm64 with buildx (checks the build; keeps no image)
	docker buildx build --platform $(PLATFORMS) --build-arg VERSION=$(VERSION) .

.PHONY: chart-lint
chart-lint: ## Lint the Helm chart and validate every example values file
	$(HELM) lint --strict $(CHART)
	@for values in $(CHART)/values.yaml $(CHART)/values-*.yaml; do \
	  echo "--- $$values"; \
	  $(HELM) template modelsure $(CHART) -f $$values \
	    | $(KUBECONFORM) -strict -summary -schema-location default -schema-location '$(CRD_SCHEMAS)'; \
	done

.PHONY: chart-package
chart-package: ## Package the Helm chart into dist/
	mkdir -p dist && $(HELM) package $(CHART) -d dist

.PHONY: airgap-bundle
airgap-bundle: image chart-package ## Save the image and chart into dist/airgap for an offline install
	mkdir -p dist/airgap
	docker save $(IMAGE) | gzip > dist/airgap/modelsure-image.tar.gz
	cp dist/modelsure-*.tgz $(CHART)/values-onprem.yaml dist/airgap/
	cd dist/airgap && shasum -a 256 * > SHA256SUMS && ls -lh

.PHONY: demo-site
demo-site: ## Build the static demo (fixture data, no server) into dist/demo-site
	pnpm install --frozen-lockfile
	pnpm --filter app build
	rm -rf dist/demo-site && mkdir -p dist && cp -R app/dist dist/demo-site
	# Single-page app: unknown paths serve the app (GitHub Pages uses 404.html, Netlify and
	# Cloudflare Pages use _redirects).
	cp dist/demo-site/index.html dist/demo-site/404.html
	printf '/*  /index.html  200\n' > dist/demo-site/_redirects
	@echo "Static demo ready in dist/demo-site ($$(du -sh dist/demo-site | cut -f1))."

.PHONY: smoke
smoke: ## Build the image and check compose end to end (needs Docker)
	deploy/test/smoke.sh

.PHONY: helm-e2e
helm-e2e: ## Install the chart on a throwaway kind cluster and check it (needs Docker, kind)
	deploy/test/helm-e2e.sh

.PHONY: clean
clean: ## Remove build output
	rm -rf dist app/dist engine/dist engine/src/modelsure/api/static
