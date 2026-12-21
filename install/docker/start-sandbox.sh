#!/usr/bin/env bash
set -euo pipefail

name=good-oj-sandbox
network=good-oj-sandbox-net
label=dev.goodoj.project
cache="$HOME/.cache/hydro/judge/local"
# Reuse the local go-judge 1.14.0 build by immutable ID, or build the bundled image.
image=sha256:26dd6e0715c02e5ccab2ed96f1bf42bc9ce2d0b80f6bdcdd1a81e55a3d0066bc

if docker container inspect "$name" >/dev/null 2>&1; then
    if [[ "$(docker container inspect -f '{{index .Config.Labels "dev.goodoj.project"}}' "$name")" != true ]]; then
        echo "Refusing to start unmanaged container $name" >&2
        exit 1
    fi
    docker start "$name" >/dev/null
else
    if ! docker image inspect "$image" >/dev/null 2>&1; then
        docker build -t good-oj-judge:local "$(dirname "$0")/judge"
        image=good-oj-judge:local
    fi
    if ! docker network inspect "$network" >/dev/null 2>&1; then
        docker network create --label "$label=true" "$network" >/dev/null
    elif [[ "$(docker network inspect -f '{{index .Labels "dev.goodoj.project"}}' "$network")" != true ]]; then
        echo "Refusing to use unmanaged network $network" >&2
        exit 1
    fi
    # HydroJudge passes absolute test file paths to go-judge.
    mkdir -p "$cache"
    docker run -d --name "$name" --label "$label=true" --privileged \
        --restart unless-stopped --network "$network" -p 127.0.0.1:5050:5050 \
        --mount "type=bind,src=$cache,dst=$cache,readonly" \
        --mount "type=bind,src=$(realpath "$(dirname "$0")/judge/mount.yaml"),dst=/etc/hydro-mount.yaml,readonly" \
        --entrypoint sandbox "$image" -mount-conf /etc/hydro-mount.yaml \
        -http-addr=:5050 -parallelism=2 -net-share=false >/dev/null
fi

for _ in {1..30}; do
    if curl --noproxy '*' -fs --max-time 2 http://127.0.0.1:5050/version | grep -q buildVersion &&
       curl --noproxy '*' -fs --max-time 2 http://127.0.0.1:5050/config | grep -q runnerConfig; then
        echo "GOOD-OJ sandbox ready on 127.0.0.1:5050"
        exit 0
    fi
    sleep 1
done
docker logs --tail 15 "$name" >&2
echo "Sandbox did not become ready in time." >&2
exit 1
