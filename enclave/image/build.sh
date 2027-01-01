#!/usr/bin/env bash
# Build the image into a file and print its digest. Uploads nothing.
# usage: enclave/image/build.sh <image.tar>   (needs docker with buildx)
set -euo pipefail
out=$(realpath "$1")
cd "$(dirname "$0")/../.."
docker buildx inspect enclave-image >/dev/null 2>&1 || docker buildx create --name enclave-image \
  --driver docker-container --driver-opt image=moby/buildkit:v0.35.2@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c >&2
export SOURCE_DATE_EPOCH=1798761600 # fixed, so that the digest depends on the content only
docker buildx build --builder enclave-image --platform linux/amd64 --no-cache --provenance=false --sbom=false \
  --file enclave/image/Dockerfile --metadata-file "$out.json" \
  --output "type=oci,dest=$out,rewrite-timestamp=true,name=enclave:built" . >&2
python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["containerimage.digest"])' "$out.json"
