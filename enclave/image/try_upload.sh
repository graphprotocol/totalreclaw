#!/usr/bin/env bash
# Try upload.sh with a registry on this computer.
# usage: enclave/image/try_upload.sh <image.tar> <digest>
set -euo pipefail
here=$(dirname "$0")
registry=$(docker run --detach --rm --publish 127.0.0.1::5000 \
  registry:3@sha256:b16f50434f3fc0f545c4b340b166b0d80f229c027859729bff1407396d006586)
trap 'docker rm --force "$registry"' EXIT
at=$(docker port "$registry" 5000/tcp)
until curl --silent --fail "http://$at/v2/" > /dev/null; do sleep 1; done

"$here/upload.sh" "$1" "$2" "$at/enclave:trial"
docker pull --quiet "$at/enclave@$2"

refused() { if "$@"; then echo "it uploaded: ${*: -1}"; exit 1; fi; }
refused "$here/upload.sh" "$1" "sha256:$(printf '0%.0s' {1..64})" "$at/enclave:other"
refused "$here/upload.sh" "$1" "$2" ghcr.io/graphprotocol/enclave:trial
for other in "$at/enclave:other" ghcr.io/example/enclave:trial ghcr.io.example.org/graphprotocol/enclave:trial; do
  refused env REGISTRY_USER=nobody REGISTRY_TOKEN=none "$here/upload.sh" "$1" "$2" "$other"
done
test "$(curl --silent "http://$at/v2/enclave/tags/list")" = '{"name":"enclave","tags":["trial"]}'
echo "upload: good"
