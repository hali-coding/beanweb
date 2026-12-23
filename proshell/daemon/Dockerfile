# shellsd: the Docker daemon BeanContainer's containers run in. The stock dind
# image plus gVisor, which puts a kernel of its own between a user's programs
# and the host's, and the tools for a disk of a fixed size (start.sh).
#
# Both are pinned. To move gVisor, take a dated release and its two checksums
# from https://storage.googleapis.com/gvisor/releases/release/<date>/<arch>/.
FROM docker:29.10.2-dind@sha256:2e5afaf0dca61bfd7da2939d4d446772b9fdcd2f9da0d18a4613d4a454dfb30c
ARG GVISOR=20261207.1
RUN set -eu; \
    apk add --no-cache xfsprogs xfsprogs-extra losetup zstd; \
    arch="$(uname -m)"; \
    case "$arch" in \
      x86_64)  sum=6e0e84ac45546101a2d95eeb98ae00e655f6f1325c3c1f30dc8f6c402d83a229d77e6da4dd2f3652b81d7c3dda3d43f99d9938337b52b48a4d5317bd8bc87129 ;; \
      aarch64) sum=bb8695169bee2d7a4782b006e95c8a9bdd843d5a5c9fd76457e3da3c64c2449a2cfdc545b2a92fb5d5684456aabf994ed97aaddfe14cd1609bcfe45932dbb50b ;; \
      *) echo "no gVisor for $arch" >&2; exit 1 ;; \
    esac; \
    wget -q -O /tmp/gvisor.tar.zstd "https://storage.googleapis.com/gvisor/releases/release/$GVISOR/$arch/gvisor.tar.zstd"; \
    echo "$sum  /tmp/gvisor.tar.zstd" | sha512sum -c -; \
    zstd -dc /tmp/gvisor.tar.zstd | tar x -C /usr/local/bin; \
    rm /tmp/gvisor.tar.zstd; \
    runsc --version
COPY daemon.json /etc/docker/daemon.json
COPY --chmod=0755 start.sh /usr/local/bin/shellsd
ENTRYPOINT ["shellsd"]
