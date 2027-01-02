#!/bin/sh
# The public images' PID 2, under tini. It runs every process the edition
# needs and stops the container when any one of them exits -- a dead
# catalogue or Pro server must not sit quietly behind a healthy-looking nginx.
#
#   desktop  the Coffee Shop (:8081) and nginx (:8080)
#   pro      Postgres first, its database, the session secret and the default
#            accounts, then the Pro server (:8090), the Coffee Shop and nginx
#
# Postgres is stopped last and with SIGINT. SIGTERM is its "smart" shutdown,
# which waits for the Pro server's connections to close, and that can outlast
# Docker's ten seconds and end in a SIGKILL and crash recovery.
set -u

PIDS=''   # stopped first, with SIGTERM
PG=''     # stopped last, with SIGINT

start() {
	"$@" &
	PIDS="$PIDS $!"
}

shutdown() {
	trap '' TERM INT
	[ -n "$PIDS" ] && kill -TERM $PIDS 2>/dev/null
	for p in $PIDS; do wait "$p" 2>/dev/null; done
	if [ -n "$PG" ]; then
		kill -INT "$PG" 2>/dev/null
		wait "$PG" 2>/dev/null
	fi
	exit "$1"
}
# `docker run <image> sh` and the like: run that instead of the services.
if [ "$#" -gt 0 ]; then
	exec "$@"
fi

trap 'shutdown 0' TERM INT

die() {
	echo "beanweb: $*" >&2
	shutdown 1
}

# One account, made only on the first start. One that already exists is left
# alone, so a rerun after a start that stopped between the two accounts
# carries on.
seed_account() { # name password display-name role default-password
	if beanweb-accounts list 2>/dev/null | awk '{ print $1 }' | grep -qix -- "$1"; then
		return 0
	fi
	out="$(printf '%s\n' "$2" | beanweb-accounts add "$1" --name "$3" ${4:+--role "$4"} 2>&1)" ||
		die "could not create the account \"$1\": $out"
	echo "beanweb: created the account \"$1\""
	[ "$2" != "$5" ] || defaults=1
}

# Both checked before either account is made: finding the second too short only
# after making the first would leave half a seed behind.
check_password() { # name password
	min="${AUTH_LOCAL_MIN_PASSWORD:-10}"
	[ "${#2}" -ge "$min" ] || die "the password for \"$1\" needs at least $min characters"
}

# A random secret in a file, made once.
make_secret() { # file bytes
	[ -s "$1" ] && return 0
	(umask 077 && node -e 'process.stdout.write(require("crypto").randomBytes(Number(process.argv[1])).toString("base64"))' "$2" >"$1") ||
		die "could not write $1"
}

pro_init() {
	PGDATA=/data/postgres
	want="$(postgres --version | sed -E 's/^[^0-9]*([0-9]+).*/\1/')"
	if [ -f "$PGDATA/PG_VERSION" ]; then
		have="$(cat "$PGDATA/PG_VERSION")"
		[ "$have" = "$want" ] || die "/data holds a PostgreSQL $have database and this image runs PostgreSQL $want.
  Start the previous image, dump it (docker exec <container> pg_dump -h 127.0.0.1 -U beanweb beanweb > beanweb.sql),
  then load that into a fresh volume with this one."
	else
		# UTF8 explicitly: the image sets no LANG, and the default would be
		# SQL_ASCII, which refuses non-ASCII text in a jsonb desktop record.
		initdb -D "$PGDATA" -U beanweb -E UTF8 --locale=C --auth=trust >/dev/null ||
			die "initdb failed; /data must be writable by uid $(id -u)"
	fi

	# Loopback and a socket in /tmp only: trust authentication reaches nothing
	# outside the container, and the port is never published.
	postgres -D "$PGDATA" -c listen_addresses=127.0.0.1 -c unix_socket_directories=/tmp &
	PG=$!
	tries=0
	until pg_isready -q -h 127.0.0.1 -U beanweb -d postgres; do
		kill -0 "$PG" 2>/dev/null || die "PostgreSQL exited during start-up"
		tries=$((tries + 1))
		[ "$tries" -lt 60 ] || die "PostgreSQL did not come up within a minute"
		sleep 1
	done
	if ! psql -h 127.0.0.1 -U beanweb -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = 'beanweb'" | grep -q 1; then
		createdb -h 127.0.0.1 -U beanweb beanweb || die "could not create the database"
	fi

	# Kept in the volume so sessions survive a restart.
	if [ -z "${SESSION_SECRET:-}" ]; then
		make_secret /data/session-secret 48
		SESSION_SECRET="$(cat /data/session-secret)"
	fi
	export SESSION_SECRET

	# What S3 drives' keys are encrypted with. Beside the database, which is no
	# more than this image can do by itself: set one of these to keep it elsewhere.
	if [ -z "${DRIVES_KEY:-}" ] && [ -z "${DRIVES_KEY_FILE:-}" ]; then
		make_secret /data/drives-key 32
		export DRIVES_KEY_FILE=/data/drives-key
	fi

	# Once only, so an account later removed or given a new password stays
	# that way. BEANWEB_*_PASSWORD therefore only matter on the first start.
	if [ ! -e /data/.accounts-seeded ]; then
		check_password "$BEANWEB_ADMIN_USER" "$BEANWEB_ADMIN_PASSWORD"
		check_password "$BEANWEB_GUEST_USER" "$BEANWEB_GUEST_PASSWORD"
		defaults=''
		seed_account "$BEANWEB_ADMIN_USER" "$BEANWEB_ADMIN_PASSWORD" Administrator administrator beanweb-admin
		seed_account "$BEANWEB_GUEST_USER" "$BEANWEB_GUEST_PASSWORD" Guest '' beanweb-guest
		touch /data/.accounts-seeded /data/.roles-seeded
		if [ -n "$defaults" ]; then
			echo "beanweb: WARNING: an account was created with its published default password." >&2
			echo "beanweb: change it: docker exec -it <container> beanweb-accounts passwd <name>" >&2
		fi
	fi

	# A volume from before there were roles: its admin was one through a setting
	# that is gone. Once, so a role taken away later stays away.
	if [ ! -e /data/.roles-seeded ]; then
		if beanweb-accounts grant "local:$BEANWEB_ADMIN_USER" administrator; then
			touch /data/.roles-seeded
		else
			echo "beanweb: WARNING: nobody may be an Administrator. To make one:" >&2
			echo "beanweb: docker exec -it <container> beanweb-accounts rescue <name>" >&2
		fi
	fi

	start env PORT=8090 node /srv/proserver/server.mjs
}

case "${BEANWEB_EDITION:-desktop}" in
	pro) pro_init ;;
	desktop) ;;
	*) die "unknown BEANWEB_EDITION: $BEANWEB_EDITION" ;;
esac

start env PORT=8081 node /app/server.mjs
# -e: as non-root, nginx cannot open its compiled-in error log.
start nginx -e /dev/stderr -c /etc/nginx/beanweb.conf

while :; do
	for p in $PIDS $PG; do
		if ! kill -0 "$p" 2>/dev/null; then
			echo "beanweb: a process exited; stopping the container" >&2
			shutdown 1
		fi
	done
	sleep 1 &
	wait $!
done
