#!/bin/sh
# Runs the Coffee Shop and nginx side by side under tini, and stops the
# container when either one exits -- a dead catalogue must not sit quietly
# behind a healthy-looking web server.
set -u

node /app/server.mjs &
shop=$!
# -e: as non-root, nginx cannot open its compiled-in error log.
nginx -e /dev/stderr -c /etc/nginx/beanweb.conf &
web=$!

stop() {
	kill -TERM "$shop" "$web" 2>/dev/null
	wait
	exit 0
}
trap stop TERM INT

while kill -0 "$shop" 2>/dev/null && kill -0 "$web" 2>/dev/null; do
	sleep 1 &
	wait $!
done

echo "beanweb: a process exited; stopping the container" >&2
kill -TERM "$shop" "$web" 2>/dev/null
wait
exit 1
