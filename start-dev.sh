#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PROFILE="good-oj-local"
PROFILE_DIR="${HOME}/.hydro/profiles/${PROFILE}"
MONGO_NAME="good-oj-mongo"

cd "$ROOT"

command -v docker >/dev/null || { echo "Docker is required." >&2; exit 1; }
command -v corepack >/dev/null || { echo "Node.js Corepack is required." >&2; exit 1; }

git submodule update --init
if [[ ! -d node_modules || ! -e node_modules/goodoj-ai-authoring || ! -e node_modules/goodoj-ai-core ]]; then
    corepack yarn@4.18.1 install
fi

UI_VERSION="$(node -p "require('./packages/ui-default/package.json').version")"
if [[ ! -f "packages/ui-default/public/theme-${UI_VERSION}.css" ]]; then
    corepack yarn build:ui
fi

mkdir -p "$PROFILE_DIR"
mkdir -p "${PROFILE_DIR}/files"
if [[ ! -e "${PROFILE_DIR}/config.json" ]]; then
    printf '%s\n' '{"url":"mongodb://127.0.0.1:27018/goodoj"}' > "${PROFILE_DIR}/config.json"
fi
if [[ ! -e "${PROFILE_DIR}/addon.json" ]]; then
    printf '%s\n' '["@hydrooj/ui-default","@hydrooj/hydrojudge","goodoj-ai-core","goodoj-ai-authoring"]' > "${PROFILE_DIR}/addon.json"
fi

if docker inspect "$MONGO_NAME" >/dev/null 2>&1; then
    label="$(docker inspect --format '{{ index .Config.Labels "dev.goodoj.project" }}' "$MONGO_NAME")"
    if [[ "$label" != "true" ]]; then
        echo "Container ${MONGO_NAME} exists but is not managed by this script." >&2
        exit 1
    fi
    docker start "$MONGO_NAME" >/dev/null
else
    docker run -d \
        --name "$MONGO_NAME" \
        --label dev.goodoj.project=true \
        --restart unless-stopped \
        -p 127.0.0.1:27018:27017 \
        -v good-oj-mongo-data:/data/db \
        mongo:8 >/dev/null
fi

bash "$ROOT/install/docker/start-sandbox.sh"

for _ in $(seq 1 30); do
    if docker exec "$MONGO_NAME" mongosh --quiet --eval 'db.adminCommand({ ping: 1 }).ok' >/dev/null 2>&1; then
        exec env HYDRO_PROFILE="$PROFILE" DEFAULT_STORE_PATH="${PROFILE_DIR}/files" corepack yarn start
    fi
    sleep 2
done

echo "MongoDB did not become ready in time." >&2
exit 1
