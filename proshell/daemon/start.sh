#!/bin/sh
# What has to be true before dockerd starts, and nothing starts if it is not.
#
#  - The disk. Everything this daemon stores is inside one file of a fixed
#    size, so no user can fill the host's disk. It is XFS with project quotas
#    because that is what Docker's per-container size limit needs. Direct I/O
#    on the loop device matters: without it a large write fills the container's
#    memory limit with unwritten cache and the kernel kills the container.
#  - The firewall. A container reaches the internet and nothing nearer: not
#    this daemon, not the compose networks, not the host's private addresses,
#    not another user. The rules go in before dockerd exists, and Docker leaves
#    DOCKER-USER alone, so there is no moment without them.
set -eu

IMG=/disk/docker.xfs
# 50g in bytes: busybox and coreutils disagree about what a suffix may be.
SIZE="$(echo "${SHELLS_DISK:-50g}" | awk 'tolower($0) ~ /^[0-9]+[mgt]$/ {
	u = tolower(substr($0, length($0))); printf "%.0f", $0 * (u == "m" ? 2^20 : u == "g" ? 2^30 : 2^40) }')"
[ -n "$SIZE" ] || { echo "shellsd: SHELLS_DISK: expected a size like 50g" >&2; exit 1; }

mkdir -p /disk /var/lib/docker
if [ ! -f "$IMG" ]; then
	rm -f "$IMG.new"
	truncate -s "$SIZE" "$IMG.new"
	mkfs.xfs -q -n ftype=1 "$IMG.new"
	mv "$IMG.new" "$IMG"
fi
# Larger is applied; smaller cannot be, as XFS does not shrink.
had="$(stat -c %s "$IMG")"
[ "$SIZE" -le "$had" ] || truncate -s "$SIZE" "$IMG"

# A container's /dev is a copy from when it was made, so the next free loop
# device may have no node in it.
loop=''
for _ in 1 2 3 4 5; do
	dev="$(losetup -f | cut -d' ' -f1)" # "/dev/loop8 (lost)" is one without a node
	[ -b "$dev" ] || mknod "$dev" b 7 "${dev#/dev/loop}"
	if losetup --direct-io=on "$dev" "$IMG"; then loop="$dev"; break; fi
	sleep 1
done
[ -n "$loop" ] || { echo "shellsd: no loop device" >&2; exit 1; }
# By name: that is what makes the kernel load XFS where nothing else uses it.
# Left to guess, mount only tries what is loaded already. And a loop device is
# the host's, so one that is no use has to be given back.
mount -t xfs -o pquota "$loop" /var/lib/docker || {
	losetup -d "$loop"
	echo "shellsd: the disk could not be mounted. Does this host's kernel have XFS?" >&2
	exit 1
}
losetup -d "$loop" # takes effect at unmount, so a killed container leaks none
[ "$SIZE" -le "$had" ] || xfs_growfs /var/lib/docker >/dev/null

iptables -N DOCKER-USER 2>/dev/null || iptables -F DOCKER-USER
for net in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 \
	192.0.0.0/24 192.168.0.0/16 198.18.0.0/15 224.0.0.0/3 ${SHELLS_BLOCK:-}; do
	iptables -A DOCKER-USER -i docker0 -d "$net" -j DROP
done
iptables -I INPUT -i docker0 -j DROP

# No arguments: that is when it sets up TLS and listens on 2376.
exec dockerd-entrypoint.sh
