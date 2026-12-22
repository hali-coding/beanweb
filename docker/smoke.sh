#!/bin/sh
# Smoke-test a running public image: release.yml runs it against the image it
# is about to push, and it runs just as well by hand.
#
#   docker run -d -p 8080:8080 beanweb:local
#   docker/smoke.sh desktop http://localhost:8080
#
# For pro, the container must have been started with the default accounts
# (or SMOKE_ADMIN_PASSWORD / SMOKE_GUEST_PASSWORD set to what it was given)
# and with PUBLIC_ORIGIN equal to the URL passed here.
set -eu

edition="${1:?usage: smoke.sh desktop|pro <url>}"
url="${2:?usage: smoke.sh desktop|pro <url>}"
url="${url%/}"

fail() {
	echo "smoke: FAIL: $*" >&2
	exit 1
}
ok() { echo "smoke: ok: $*"; }

# --- ready ------------------------------------------------------------------
case "$edition" in
	desktop) ready=/api/coffeeshop/health limit=30 ;;
	# The first start runs initdb, the migrations and two password hashes.
	pro) ready=/api/pro/health limit=60 ;;
	*) fail "unknown edition: $edition" ;;
esac
i=0
until curl -sf -o /dev/null "$url$ready"; do
	i=$((i + 1))
	[ "$i" -lt "$limit" ] || fail "$ready did not answer within ${limit}s"
	sleep 1
done
ok "$ready answers"

# --- both editions ----------------------------------------------------------
curl -sf "$url/" | grep -q '<div id="root"' || fail "/ does not serve the app"
ok "/ serves the app"
curl -sf -o /dev/null "$url/boot" || fail "/boot does not fall back to index.html"
ok "the SPA fallback works"
curl -sfI "$url/" | grep -qi '^connection-allowlist: (response-origin' || fail "/ is served without its Connection-Allowlist"
ok "/ says where it may connect"

packages="$(curl -sf "$url/api/coffeeshop/packages")" || fail "the catalogue does not answer"
printf "%s" "$packages" | jq -e 'length > 0' >/dev/null || fail "the catalogue is empty"
printf "%s" "$packages" | jq -e --arg e "$edition" 'all(.editions == null or (.editions | index($e)))' >/dev/null ||
	fail "the catalogue lists a package this edition cannot run"
id="$(printf "%s" "$packages" | jq -r '.[0].id')"
curl -sf -o /dev/null "$url/api/coffeeshop/packages/$id/download" || fail "$id does not download"
ok "the catalogue lists $(printf "%s" "$packages" | jq -r '[.[].id] | join(", ")')"

[ "$edition" = pro ] || exit 0

# --- pro: sign-in -----------------------------------------------------------
api="$url/api/pro"
jar="$(mktemp)"
trap 'rm -f "$jar"' EXIT

curl -sf "$api/session" | jq -e '.user == null' >/dev/null || fail "/session should have nobody signed in"
ok "nobody is signed in to begin with"

# login <name> <password> [origin] -> prints the HTTP status, keeps the cookie
login() {
	: >"$jar"
	jq -n --arg u "$1" --arg p "$2" '{username: $u, password: $p}' |
		curl -s -o /dev/null -w '%{http_code}' -c "$jar" -H 'Content-Type: application/json' \
			-H "Origin: ${3:-$url}" --data-binary @- "$api/auth/local/login"
}
session() { curl -sf -b "$jar" "$api/session"; }

admin="${SMOKE_ADMIN_USER:-admin}"
guest="${SMOKE_GUEST_USER:-guest}"

[ "$(login "$admin" "${SMOKE_ADMIN_PASSWORD:-beanweb-admin}")" = 200 ] || fail "$admin cannot sign in"
session | jq -e --arg u "$admin" '.user.name == $u and .user.admin == true' >/dev/null ||
	fail "$admin is not signed in as an admin"
ok "$admin signs in, as an admin"

[ "$(login "$guest" "${SMOKE_GUEST_PASSWORD:-beanweb-guest}")" = 200 ] || fail "$guest cannot sign in"
session | jq -e --arg u "$guest" '.user.name == $u and .user.admin == false' >/dev/null ||
	fail "$guest is not signed in as an ordinary user"
ok "$guest signs in, not as an admin"

[ "$(login "$admin" not-the-password)" = 401 ] || fail "a wrong password was not refused with 401"
ok "a wrong password is refused"

[ "$(login "$admin" "${SMOKE_ADMIN_PASSWORD:-beanweb-admin}" https://elsewhere.example)" = 403 ] ||
	fail "a sign-in from another Origin was not refused"
ok "a sign-in from another Origin is refused"
