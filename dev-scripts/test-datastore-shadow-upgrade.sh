#!/usr/bin/env bash
# Run on a disposable Docker host. Installs a real single-node Swarm.
set -euo pipefail

if [[ -e /captain || $(docker info --format '{{.Swarm.LocalNodeState}}') != inactive ]]; then
    echo 'This test requires a fresh Docker host without /captain or a Swarm.' >&2
    exit 1
fi

candidate=${1:-caprover-shadow-test:local}
if [[ $# = 0 ]]; then
    docker build -f release/dockerfile.edge -t "$candidate" .
else
    docker pull "$candidate"
fi
initial=$(openssl rand -hex 8)
saved=$(openssl rand -hex 8)
updated=$(openssl rand -hex 8)
ip=$(hostname -I | awk '{print $1}')
docker run --detach --name stable-installer \
    -e MAIN_NODE_IP_ADDRESS="$ip" -e BY_PASS_PROXY_CHECK=true \
    -e ACCEPTED_TERMS=true -e DEFAULT_PASSWORD="$initial" \
    -v /var/run/docker.sock:/var/run/docker.sock -v /captain:/captain \
    caprover/caprover:1.16.1 >/dev/null

api=http://127.0.0.1:3000/api/v2
login() {
    local password=$1 token
    for ((i=0; i<120; i++)); do
        if token=$(curl -fs --max-time 5 -d "password=$password" "$api/login/" |
            jq -er 'select(.status == 100) | .data.token'); then
            printf '%s' "$token"
            return
        fi
        sleep 2
    done
    echo 'CapRover login did not become ready.' >&2
    return 1
}
change_password() {
    curl -fs --max-time 15 -H "x-captain-auth: $1" \
        -d "oldPassword=$2&newPassword=$3" "$api/user/changepassword/" |
        jq -e '.status == 100' >/dev/null
}
token=$(login "$initial")
change_password "$token" "$initial" "$saved"
sudo test ! -e /captain/datastore-shadow
docker service update --detach=false --no-resolve-image --image "$candidate" \
    --env-add CAPROVER_DISABLE_ANALYTICS=true captain-captain
token=$(login "$saved")
change_password "$token" "$saved" "$updated"

file=/captain/data/config-captain.json
shadow=/captain/datastore-shadow/config-captain.json
sudo cmp --silent "$file" "$shadow"
test "$(sudo stat -c %a "$shadow")" = 600
test "$(sudo stat -c %a /captain/datastore-shadow)" = 700

docker service update --detach=false --force captain-captain
login "$updated" >/dev/null
sudo cmp --silent "$file" "$shadow"
