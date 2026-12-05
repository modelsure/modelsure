# Roadmap

What is planned, roughly in order. Nothing here exists yet; [`README.md`](README.md#what-works-today) says what does. Dates are not promised. If something here matters to you, say so in an issue: it moves things up.

## Next

- **Publish 0.1.0a1.** The Python package on PyPI (so `uvx modelsure` works), the image on GHCR, the Helm chart as an OCI artefact and the TypeScript SDK on npm. The release workflow is ready; it needs the publishing switches turned on.
- **First real installs.** The Helm chart on GKE, EKS and AKS has been rendered and schema-checked, not installed on a real cluster. Fix what the first installs find.
- **Importers tested on real exports.** Langfuse, LangSmith, Azure API Management and Vertex AI are built from the vendors' documentation and marked beta until checked against real files. Live import from those services, not only from exported files.
- **Calling Bedrock and Vertex AI directly,** so a gateway is no longer needed in front of them, and capturing streamed Bedrock calls in the Python SDK.
- **Runs that resume.** An interrupted comparison starts again from the beginning today.
- **Discounts that apply.** Negotiated discounts saved in the app are stored but not yet used in cost; the `cost:` settings in `modelsure.yaml` are.
- **Retired models keep their last known price,** so a comparison against a retired model still shows cost.

## Later

- **Cost closer to the invoice:** prompt caching, batch pricing and reserved or provisioned capacity in the cost of each model.
- **Per-language results,** with input and output token differences between models shown beside cost.
- **Capacity for a fixed GPU fleet:** which models fit your GPUs, and their measured throughput at your peak.
- **Named people:** user accounts, roles and single sign-on, and a signed record of each decision (runs, benchmark, judge, approver) that can be handed to a risk or change board.
- **Watch rules:** test again automatically when a model is released, changes price or retires, and post what changed.
- **More exports:** besides the LiteLLM config and a patch for model names in code, Terraform and other gateways' configs.
- **ModelSure Cloud:** a hosted service in a US and an EU region. Sign-in and billing are not live yet.
- **A worker inside your own network** for the hosted service, so request text never leaves it.

## Not planned

- Sitting in the request path. ModelSure only ever receives copies of traffic.
