#!/usr/bin/env bash
# BeanWeb Pro on this machine, for development: the Pro server and its
# database, two S3 servers (RustFS and MinIO), BeanContainer, the Coffee Shop, and the client with hot reload.
#
#   npm run pro up        start it, and print how to use it
#   npm run pro down      stop it, and delete everything that was in it
#   npm run pro status    print that again
#   npm run pro logs      follow the servers' logs (or: logs proshell)
#
# Nothing is kept: `down` deletes accounts, desktops and containers, and `up`
# begins from nothing. It has a compose project of its own, so it touches no
# other. Ports, if these are taken: WEB_PORT, API_PORT, STORE_PORT.
# WITH_BEANCONTAINER=false npm run pro up builds it without the Linux shell.
set -euo pipefail
exec 3>&2 # past what wait_for silences
cd "$(dirname "$0")/.."

PROJECT=beanweb-pro-dev
PASSWORD=beanweb-local
# As in proserver/dev/stack.env.
S3_KEY=beanweb-dev
S3_SECRET=beanweb-dev-secret
STATE=node_modules/.cache/$PROJECT

usage() { sed -n '2,/^set /{/^#/s/^# \{0,1\}//p}' "$0"; }
say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
die() { printf '\033[31mpro:\033[0m %s\n' "$*" >&3; exit 1; }

# A running stack keeps the ports it was started with, whatever is set now.
if [ -f "$STATE/ports" ]; then . "$STATE/ports"; fi
: "${WEB_PORT:=5173}" "${API_PORT:=8090}" "${STORE_PORT:=8080}" "${WITH_BEANCONTAINER:=true}"
URL="http://localhost:$WEB_PORT"
# Exported, as compose lets the shell's own PORT and the like win.
export WEB_PORT API_PORT STORE_PORT PUBLIC_ORIGIN="$URL" PORT="$API_PORT" BIND_ADDR=127.0.0.1 \
  PKG_HOST_DIR=../pkgs/dist PROSHELL_BUILD=../proshell WITH_BEANCONTAINER COMPOSE_PROFILES=

# `shells` always, but for `up` without them: `down` has to find all there is.
compose() {
  docker compose -p "$PROJECT" --env-file proserver/dev/stack.env \
    -f proserver/docker-compose.yml -f proserver/dev/stack.yml --profile "${PROFILE:-shells}" --profile "${MINIO_PROFILE:-minio}" "$@"
}

# The client's process, if it is still that: a pid can be someone else's by now.
client() {
  local pid
  pid="$(cat "$STATE/client.pid" 2>/dev/null)" || return 1
  ps -p "$pid" -o args= 2>/dev/null | grep -q 'vite.*--mode pro' && echo "$pid"
}

busy() { (exec 4<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

# wait_for <seconds> <what> <command...>
wait_for() {
  local end=$((SECONDS + $1)) what="$2"
  shift 2
  until "$@" >/dev/null 2>&1; do
    [ "$SECONDS" -lt "$end" ] || die "$what did not start in time. See: npm run pro logs, and $STATE/client.log"
    sleep 0.5
  done
}
# Vite runs once per checkout, so a client started by hand is in the way too.
client_answers() {
  curl -sf "$URL/api/pro/health" && return
  client || { grep -m3 -iE 'error|another' "$STATE/client.log" >&3; die 'The client stopped. `npm run pro down`, and then try again.'; }
  return 1
}
shells_ready() { compose logs proshell 2>/dev/null | grep -q 'ready, image'; }

up() {
  if client >/dev/null && [ -n "$(compose ps -q proserver 2>/dev/null)" ]; then
    say 'Already running.'
    details
    return
  fi
  command -v docker >/dev/null || die 'Docker is needed.'
  docker info >/dev/null 2>&1 || die 'Docker is not running, or you may not use it.'
  [ -d node_modules/vite ] || die 'Run npm install first.'
  wipe # what an interrupted run, or a reboot, left behind
  for p in "WEB_PORT $WEB_PORT" "API_PORT $API_PORT" "STORE_PORT $STORE_PORT"; do
    ! busy "${p#* }" || die "Port ${p#* } is in use. Stop what has it, or choose another: ${p% *}=$((${p#* } + 1000)) npm run pro up"
  done

  mkdir -p "$STATE"
  printf 'WEB_PORT=%s API_PORT=%s STORE_PORT=%s WITH_BEANCONTAINER=%s\n' "$WEB_PORT" "$API_PORT" "$STORE_PORT" "$WITH_BEANCONTAINER" > "$STATE/ports"
  say 'Packing the Coffee Shop packages'
  npm run --silent build:pkgs > "$STATE/pkgs.log" 2>&1 || die "That failed. See $STATE/pkgs.log"
  say 'Building and starting the servers (a few minutes the first time)'
  local PROFILE=shells
  [ "$WITH_BEANCONTAINER" = true ] || PROFILE=none
  MINIO_PROFILE=none compose up -d --build > "$STATE/up.log" 2>&1 || { tail -20 "$STATE/up.log" >&2; die 'The servers did not start.'; }
  wait_for 90 'The Pro server' curl -sf "http://localhost:$API_PORT/api/pro/health"
  say 'Starting the client'
  PRO_URL="http://localhost:$API_PORT" STORE_URL="http://localhost:$STORE_PORT" \
    nohup node node_modules/vite/bin/vite.js --mode pro --port "$WEB_PORT" --strictPort > "$STATE/client.log" 2>&1 < /dev/null &
  echo $! > "$STATE/client.pid"
  wait_for 30 'The client' client_answers
  say 'Making the accounts'
  account admin Admin --role administrator
  account power Power --groups power-users
  account staff Staff --groups staff
  compose exec -T proserver node accounts.mjs grant group:power-users beancontainer >/dev/null
  say 'Making the S3 drives'
  drive rustfs
  if compose up -d --no-deps minio >> "$STATE/up.log" 2>&1; then
    drive minio
  else
    say 'MinIO could not be fetched, so this goes on without it. MINIO_IMAGE names another image.'
  fi
  if [ "$WITH_BEANCONTAINER" = true ]; then
    say "Building the users' Linux image (a few minutes)"
    wait_for 900 'BeanContainer' shells_ready
  fi
  details
}

# account <name> <display name> <what to add it with...>
account() {
  local name="$1" shown="$2"
  shift 2
  printf '%s\n' "$PASSWORD" | compose exec -T proserver node accounts.mjs add "$name" --name "$shown" "$@" >/dev/null
}

# drive <service>: a bucket with a few files, given to everyone by the administrator.
drive() {
  local jar api="http://localhost:$API_PORT/api/pro"
  compose exec -T proserver node --input-type=module - "http://$1:9000" < proserver/dev/bucket.mjs >> "$STATE/up.log" 2>&1 ||
    die "$1 did not take a bucket. See $STATE/up.log"
  jar="$(mktemp)"
  send() { curl -sf -b "$jar" -c "$jar" -H 'Content-Type: application/json' -H "Origin: $URL" -d "$2" "$api$1" >/dev/null; }
  send /auth/local/login "{\"username\":\"admin\",\"password\":\"$PASSWORD\"}" &&
    send /admin/drives "{\"name\":\"$1\",\"endpoint\":\"http://$1:9000\",\"region\":\"us-east-1\",\"bucket\":\"beanweb\",\"prefix\":\"\",\"pathStyle\":true,\"readOnly\":false,\"accessKeyId\":\"$S3_KEY\",\"secretAccessKey\":\"$S3_SECRET\",\"everyone\":\"write\",\"groups\":[]}" ||
    { rm -f "$jar"; die "The drive on $1 could not be added."; }
  rm -f "$jar"
}

wipe() {
  local pid
  if pid="$(client)"; then kill "$pid" 2>/dev/null || true; fi
  compose down -v --remove-orphans --timeout 5 >/dev/null 2>&1 || die 'Docker could not remove the last one. Try: npm run pro status'
  rm -rf "$STATE"
}

down() {
  say 'Stopping, and deleting everything in it'
  wipe
  say 'Gone. The built images are kept, so the next start is quick.'
}

details() {
  local b=$'\033[1m' n=$'\033[0m' pid has=', has BeanContainer' group=", whose role gives it BeanContainer"
  local without=', does not have it' containers="
    docker exec $PROJECT-shellsd-1 docker ps -a     users' containers"
  [ "$WITH_BEANCONTAINER" = true ] || { has='' group='' without=' (BeanContainer is left out of this build)' containers=''; }
  pid="$(client)" || pid='not running'
  cat <<TEXT

  ${b}BeanWeb Pro${n}   $URL

  ${b}Sign in${n}       password for all: ${b}$PASSWORD${n}
    admin       administrator$has
    power       in power-users$group
    staff       ordinary user, with what everyone has: every app$without

  ${b}Addresses${n}
    client        $URL   (vite, hot reload, pid $pid)
    Pro server    http://localhost:$API_PORT/api/pro/health
    Coffee Shop   http://localhost:$STORE_PORT/api/coffeeshop

  ${b}S3 drives${n}     rustfs and minio are in the root for everyone. To add one by hand:
    http://rustfs:9000 or http://minio:9000, bucket beanweb, key $S3_KEY, secret $S3_SECRET

  ${b}Servers${n}
$(compose ps -a --format '{{.Service}}	{{.Status}}' | expand -t 14 | sed 's/^/    /')

  ${b}Commands${n}
    npm run pro logs                      follow the servers' logs
    tail -f $STATE/client.log
    docker exec -it $PROJECT-db-1 psql -U beanweb
    docker exec -it $PROJECT-proserver-1 node accounts.mjs users$containers
    npm run pro down                      stop, and ${b}delete everything${n}

  Client changes show at once. After changing a server: down, then up.

TEXT
}

case "${1:-}" in
  up) up ;;
  down) down ;;
  status)
    [ -n "$(compose ps -aq 2>/dev/null)" ] || client >/dev/null || die 'Not running. Start it with: npm run pro up'
    details ;;
  logs) shift; compose logs -f --tail=100 "$@" ;;
  *) usage; [ -z "${1:-}" ] || exit 1 ;;
esac
