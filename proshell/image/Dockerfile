# What a BeanContainer user gets. Ubuntu's own image is a base for services and
# has next to nothing in it; this adds sudo, tmux to keep the shell when the
# window closes, and what people expect to find on a server they log in to.
# ping loses its file capability: the container is not given NET_RAW, so the
# kernel would refuse to start it, and it works without. traceroute does not.
# Compilers and the like are `apt install`: they are large, and everyone's
# start and disk would pay for them.
#
# A change here is a new image, which reaches a user when they reset.
FROM ubuntu:26.04@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      bash-completion ca-certificates curl less nano sudo tmux \
      openssh-client git rsync wget vim \
      bind9-dnsutils iproute2 iputils-ping netcat-openbsd \
      file htop jq lsof procps psmisc python3 python3-venv tree \
      bzip2 unzip xz-utils zip \
 && setcap -r /usr/bin/ping \
 && userdel -r ubuntu \
 && echo '#1000 ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/bean \
 && chmod 0440 /etc/sudoers.d/bean \
 && mkdir /storage
COPY tmux.conf /usr/local/share/beancontainer/tmux.conf
# Not COPY --chmod: Docker's API builds without BuildKit.
# The account itself is bean-init's, as its name is not known yet.
COPY bean-init bean-attach bean-detach /usr/local/bin/
RUN chmod 0755 /usr/local/bin/bean-init /usr/local/bin/bean-attach /usr/local/bin/bean-detach
ENV LANG=C.UTF-8
CMD ["bean-init", "bean"]
