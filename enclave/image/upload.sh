#!/usr/bin/env bash
# Copy a built image to a registry as it is, and check that the registry has the same one.
# usage: REGISTRY_USER=… REGISTRY_TOKEN=… enclave/image/upload.sh <image.tar> <digest> <name:tag>
# (needs skopeo; without REGISTRY_TOKEN: a registry on this computer, without TLS)
set -euo pipefail
tar=$1 digest=$2 target=$3
# The digest is the hash of the manifest, and the manifest holds the hash of every layer.
same() {
  local found
  found=$(skopeo inspect --raw "$@" | sha256sum)
  [ "sha256:${found%% *}" = "$digest" ] || { echo "not the image $digest: ${*: -1}" >&2; return 1; }
}
same "oci-archive:$tar"
to=(--dest-tls-verify=true) from=(--tls-verify=true)
if [ -n "${REGISTRY_TOKEN:-}" ]; then
  skopeo login --username "$REGISTRY_USER" --password-stdin "${target%%/*}" <<< "$REGISTRY_TOKEN"
else
  [[ $target == 127.0.0.1:* ]] || { echo "no REGISTRY_TOKEN" >&2; exit 2; }
  to=(--dest-tls-verify=false) from=(--tls-verify=false)
fi
skopeo copy --preserve-digests "${to[@]}" "oci-archive:$tar" "docker://$target"
same "${from[@]}" "docker://$target"
same "${from[@]}" "docker://${target%:*}@$digest"
echo "${target%:*}@$digest"
