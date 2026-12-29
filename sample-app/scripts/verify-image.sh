#!/usr/bin/env bash
# Starts an image under production-like restrictions and checks that it behaves.
# Usage: verify-image.sh IMAGE EXPECTED_COMMIT
set -euo pipefail

image=$1
commit=$2
container=$(docker run -d --read-only --cap-drop ALL --security-opt no-new-privileges -p 127.0.0.1::3000 "$image")

finish() {
  result=$?
  if [ "$result" -ne 0 ]; then
    echo "FAILED. Container log:"
    docker logs "$container" || true
  fi
  docker rm -f "$container" > /dev/null
  exit "$result"
}
trap finish EXIT

fail() { echo "  not ok: $1"; exit 1; }
pass() { echo "  ok: $1"; }

for _ in $(seq 30); do
  status=$(docker inspect -f '{{.State.Health.Status}}' "$container")
  [ "$status" = healthy ] && break
  sleep 1
done
[ "$status" = healthy ] || fail "Docker health check is $status"
pass "Docker health check"

url="http://$(docker port "$container" 3000/tcp | head -n 1)"
[ "$(curl -s -o /dev/null -w '%{http_code}' "$url/health")" = 200 ] || fail "/health did not return 200"
pass "/health returns 200"

version=$(curl -fsS "$url/api/version")
[[ "$version" == *"\"commit\":\"$commit\""* ]] || fail "/api/version returned $version"
pass "/api/version reports $commit"

[ "$(docker exec "$container" id -u)" != 0 ] || fail "container runs as root"
pass "runs as a non-root user"

docker stop -t 15 "$container" > /dev/null
[ "$(docker inspect -f '{{.State.ExitCode}}' "$container")" = 0 ] || fail "did not stop cleanly"
pass "stops cleanly on SIGTERM"

docker logs "$container" 2>&1 | grep -q '"msg":"stopped"' || fail "structured shutdown log is missing"
pass "logs are structured JSON"
