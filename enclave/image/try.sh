#!/usr/bin/env bash
# Start a built image as the machine would: the measured compose file, the fake
# machine on the real socket path, no network for the model.
# usage: enclave/image/try.sh <image.tar> <digest>   (writes /var/run/dstack.sock: CI only)
set -euo pipefail
tar=$(realpath "$1") digest=$2
cd "$(dirname "$0")/.."
work=$(mktemp -d)
chmod 777 "$work"
docker load --input "$tar"

echo "== the model, without a network"
docker run --rm --network none --read-only --cap-drop ALL enclave:built python -c '
from totalreclaw.embedding import get_embedding
assert len(get_embedding("hello")) == 640'

echo "== the test suite, on the packages of the image"
pip install --quiet --target "$work/pytest" pytest==9.2.0 pytest-asyncio==1.5.0
chmod -R go+rX "$work/pytest"
docker run --rm --tmpfs /tmp --volume "$PWD/..:/repo:ro" --volume "$work/pytest:/pytest:ro" --workdir /repo/enclave \
  --env PYTHONPATH=/app/lib:/pytest enclave:built python -m pytest -q -p no:cacheprovider tests

echo "== the measured file"
operator=$(docker run --rm --volume "$work:/work" enclave:built python -c '
from pathlib import Path
from eth_account import Account
made = Account.create()
Path("/work/operator.key").write_text(made.key.hex())
print(made.address)')
python3 - "$digest" "$work/inputs.json" "$operator" <<'PY'
import json, sys
inputs = json.load(open("deploy/staging.example.json"))
inputs["image"] = inputs["image"].split("@")[0] + "@" + sys.argv[1]
# As on the staging machine: by invitation, with an operator.
inputs["environment"] |= {
    "ENCLAVE_ALLOW_OWNER_EOA": "1",
    "ENCLAVE_OPERATOR_ADDRESS": sys.argv[3],
    "ENCLAVE_REQUIRE_INVITATION": "1",
}
json.dump(inputs, open(sys.argv[2], "w"))
PY
docker run --rm --volume "$PWD/deploy:/w/deploy:ro" --volume "$work:/work" --workdir /w enclave:built \
  python -m deploy.app_compose make /work/inputs.json /work/app-compose.json
# What changes here: the name of the image, which is in no registry, the certificate server, and
# the port on this computer: any free one, because port 443 is sometimes in use on a CI machine.
python3 - "$work" <<'PY'
import json, sys
inner = json.loads(json.load(open(sys.argv[1] + "/app-compose.json"))["docker_compose_file"])
inner["services"]["enclave"]["image"] = "enclave:built"
assert inner["services"]["front"]["ports"] == ["443:8443"]
inner["services"]["front"]["ports"] = ["127.0.0.1::8443"]
front = inner["services"]["front"]["environment"]
real = "https://acme-v02.api.letsencrypt.org/directory;"
assert real in front["FRONT_CONF"]
front["FRONT_CONF"] = front["FRONT_CONF"].replace(real, "https://pebble:14000/dir; ssl_verify off;")
json.dump(inner, open(sys.argv[1] + "/docker-compose.yaml", "w"))
PY

echo "== start, and start again with the same data"
# The start script, in a container: its /var/lib is not the one of this computer.
start_script() {
  sudo mkdir -p /dstack/persistent
  docker run --rm --network none --user 0:0 --volume "$PWD/deploy/init.sh:/init.sh:ro" \
    --volume /dstack/persistent:/dstack/persistent enclave:built bash -euc '
mkdir -p /var/lib/{docker,containerd,containerd-stargz-grpc,nerdctl,sysbox}/old
source /init.sh
test ! -e /var/lib/docker/old'
}
start_script
sudo PYTHONPATH="$PWD" "$(command -v python3)" -m tests.fake_machine /var/run/dstack.sock &
compose=(docker compose --project-name enclave-try --file "$work/docker-compose.yaml" --file image/try.compose.yaml)
trap '"${compose[@]}" logs; "${compose[@]}" down --volumes; sudo pkill -f tests.fake_machine' EXIT
until [ -S /var/run/dstack.sock ]; do sleep 1; done
healthy() {
  for _ in $(seq 60); do
    "${compose[@]}" exec -T enclave python -c '
import json, urllib.request
base = "http://127.0.0.1:8080"
assert urllib.request.urlopen(base + "/healthz", timeout=5).status == 200
print(json.load(urllib.request.urlopen(base + "/.well-known/totalreclaw-enclave.json", timeout=5)))' 2>/dev/null && return
    sleep 1
  done
  return 1
}
"${compose[@]}" up --detach
healthy
"${compose[@]}" exec -T enclave sh -c 'test "$(id -u)" = 10001 && test -s /data/enclave.sqlite3 && ! touch /app/x 2>/dev/null'
front() {  # the port is another one after each start
  local at
  at=$("${compose[@]}" port front 8443)
  python3 image/try_front.py "${at##*:}" enclave-staging.example.org "$@"
}
before=$(front certificate)
# The certificate is kept from here on, but the test certificate server makes a new root at each start.
docker run --rm --network enclave-try_default enclave:built python -c '
import ssl, urllib.request
context = ssl._create_unverified_context()
print(urllib.request.urlopen("https://pebble:15000/roots/0", context=context).read().decode())' > "$work/root.pem"
sudo touch /dstack/persistent/enclave/from-before
"${compose[@]}" down --volumes
start_script
"${compose[@]}" up --detach
healthy
"${compose[@]}" exec -T enclave test -e /data/from-before

echo "== the ways out"
"${compose[@]}" exec -T enclave python - < image/try_ways_out.py

echo "== the front door"
test "$before" = "$(front certificate)"
front
if "${compose[@]}" logs front | grep -E "connect/x|192\.0\.2"; then
  echo "the front door wrote a path or an address into its log"
  exit 1
fi

echo "== the word of a service that cannot start"
data=/dstack/persistent/enclave
"${compose[@]}" stop enclave
sudo cp -a "$data" "$work/kept"
sudo sh -c "rm -f $data/enclave.sqlite3-*; yes damaged | head -c 8192 > $data/enclave.sqlite3"
"${compose[@]}" start enclave
front word storage
"${compose[@]}" stop enclave
sudo rm -rf "$data"
sudo mv "$work/kept" "$data"
"${compose[@]}" start enclave
healthy

echo "== two users and the operator, through the front door"
# The container with the users is also the memory service and the chain, under their
# real names. The service trusts no other certificate from here on.
steps() { "${compose[@]}" --file image/try_together.compose.yaml "$@"; }
export TRIAL="$work"
docker run --detach --name enclave-users --network enclave-try_default \
  --network-alias api-staging.totalreclaw.xyz --network-alias rpc.gnosischain.com \
  --tmpfs /tmp --volume "$PWD/..:/repo:ro" --volume "$work/pytest:/pytest:ro" --volume "$work:/work" \
  --workdir /repo/enclave --env PYTHONPATH=/app/lib:/pytest enclave:built python -m tests.local_run --front /work
answer() {
  until [ -e "$work/$1.please" ]; do
    [ "$(docker inspect --format '{{.State.Running}}' enclave-users)" = true ] || return 1
    sleep 1
  done
  "${@:2}"
  touch "$work/$1.done"
}
users_end() { docker logs enclave-users; docker rm --force enclave-users; }
trap 'users_end; "${compose[@]}" logs; "${compose[@]}" down --volumes; sudo pkill -f tests.fake_machine' EXIT
start() { steps up --detach --force-recreate --no-deps enclave front; }
stop() {
  steps stop enclave front
  steps logs --no-color --no-log-prefix enclave front >> "$work/service.log"
}
restart() { stop && start; }
answer start start
answer restart restart
answer stop stop
test "$(docker wait enclave-users)" = 0
