# Runs at each start of the machine, before Docker (dstack "init_script"), and is part of the measured file.
# What an earlier version left in Docker's folders must not run or be used next to this version:
# the folders start empty, and the images are loaded again by digest. If a step fails, nothing starts.
# dstack sources this file in its own start script, so it runs in a subshell.
(
  set -euo pipefail
  for folder in docker containerd containerd-stargz-grpc nerdctl sysbox; do
    find "/var/lib/$folder" -mindepth 1 -delete
    test -z "$(ls -A "/var/lib/$folder")"
  done
  data=/dstack/persistent/enclave
  test ! -L "$data"
  mkdir -p "$data"
  chown 10001:10001 "$data"
  chmod 0700 "$data"
) &
# "wait" and not "if": inside an "if" bash would ignore the "set -e" above.
wait $! || {
  echo "init: the folders are not ready, nothing is started" >&2
  # A plain failure could let Docker start while the machine shuts down.
  systemctl reboot --force --force || true
  sleep infinity
}
