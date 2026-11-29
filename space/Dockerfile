# A paddock space: one shared Linux desktop that agents drive with cua-driver
# and people watch and control through screen-relay. paddockd is the single
# front door (one port, one token) in front of both.
FROM node:24-trixie-slim
LABEL org.opencontainers.image.source="https://github.com/ailio-technologies-inc/paddock" \
      org.opencontainers.image.description="A paddock space: a shared desktop with Google Chrome that agents drive with cua-driver and people watch with screen-relay" \
      org.opencontainers.image.licenses="Apache-2.0"

ARG TARGETARCH
ARG SCREEN_RELAY_VERSION=0.1.5
ARG CUA_DRIVER_VERSION=0.68.0
ARG TAILSCALE_VERSION=1.104.7
ARG TAILSCALE_SHA256_AMD64=e56693ff74a64f2591b7e819c280635a100aae1ddfb0ef058fcd052b7cd8d16c
ARG TAILSCALE_SHA256_ARM64=d6bed2720310b328b861f943d7b4016c5358a9bad60575eb51e8143b79068484

ENV DEBIAN_FRONTEND=noninteractive

# Desktop apps the space starts with, plus what AT-SPI needs in a container.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       tini procps ca-certificates curl dbus dbus-x11 at-spi2-core \
       gnupg mousepad xfce4-terminal fonts-noto-color-emoji fonts-noto-cjk fonts-liberation \
       sqlite3 tzdata \
    # A GPU passed through (paddock up --gpu): Vulkan and EGL for Chrome's
    # GPU process. Mesa drives Intel and AMD; NVIDIA's own libraries come in
    # through the NVIDIA container runtime.
       libvulkan1 mesa-vulkan-drivers libegl1 libgl1-mesa-dri libgbm1 vulkan-tools \
    && rm -rf /var/lib/apt/lists/*

# Google Chrome (not Chromium): what people really run, so sites see an
# ordinary Chrome. From Google's signed apt repository; amd64 and arm64.
RUN curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg \
    && echo "deb [arch=${TARGETARCH} signed-by=/usr/share/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends google-chrome-stable \
    && rm -rf /var/lib/apt/lists/*

# screen-relay: the X11 display, the XFCE desktop and the H.264 engine.
RUN useradd --create-home --shell /bin/bash paddock \
    && npm install -g "screen-relay@${SCREEN_RELAY_VERSION}" \
    && HOME=/home/paddock screen-relay install --yes \
    && chown -R paddock:paddock /home/paddock \
    && rm -rf /root/.npm /var/lib/apt/lists/* \
    && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix

# cua-driver: the release tarball, checked against the release's checksums.
RUN set -eu; \
    case "$TARGETARCH" in amd64) arch=x86_64 ;; arm64) arch=arm64 ;; *) echo "unsupported arch $TARGETARCH" >&2; exit 1 ;; esac; \
    base="https://github.com/trycua/cua/releases/download/cua-driver-rs-v${CUA_DRIVER_VERSION}"; \
    tarball="cua-driver-rs-${CUA_DRIVER_VERSION}-linux-${arch}.tar.gz"; \
    cd /tmp; \
    curl -fsSLO "$base/$tarball"; curl -fsSLO "$base/checksums.txt"; \
    grep " $tarball\$" checksums.txt | sha256sum -c -; \
    tar xzf "$tarball"; \
    install -d /opt/cua-driver; cp -a "cua-driver-rs-${CUA_DRIVER_VERSION}-linux-${arch}/." /opt/cua-driver/; \
    ln -s /opt/cua-driver/cua-driver /usr/local/bin/cua-driver; \
    rm -rf /tmp/*

# Tailscale, for a space whose browser leaves through an exit node on your
# tailnet (paddock up --exit-node). Userspace networking: no TUN device and no
# capabilities; only the browser's traffic goes through it.
RUN set -eu; \
    case "$TARGETARCH" in amd64) sum="$TAILSCALE_SHA256_AMD64" ;; arm64) sum="$TAILSCALE_SHA256_ARM64" ;; *) exit 1 ;; esac; \
    cd /tmp; curl -fsSLo ts.tgz "https://pkgs.tailscale.com/stable/tailscale_${TAILSCALE_VERSION}_${TARGETARCH}.tgz"; \
    echo "$sum  ts.tgz" | sha256sum -c -; \
    tar xzf ts.tgz; install -m 755 "tailscale_${TAILSCALE_VERSION}_${TARGETARCH}/tailscale" "tailscale_${TAILSCALE_VERSION}_${TARGETARCH}/tailscaled" /usr/local/bin/; \
    rm -rf /tmp/*

# Chrome's managed policy (WebRTC kept inside the proxy when a space has one).
# paddockd writes it, so the folder belongs to the space's user.
RUN mkdir -p /etc/opt/chrome/policies/managed && chown paddock:paddock /etc/opt/chrome/policies/managed

COPY paddockd /opt/paddockd
RUN cd /opt/paddockd && npm ci --omit=dev && rm -rf /root/.npm

COPY entrypoint.sh /usr/local/bin/paddock-entrypoint
RUN chmod 755 /usr/local/bin/paddock-entrypoint \
    && mkdir -p /data && chown paddock:paddock /data

USER paddock
WORKDIR /home/paddock
# Everything that should survive a restart lives here: browser profiles,
# app data, leases and the activity log.
VOLUME /data
EXPOSE 7700
ENTRYPOINT ["tini", "--", "paddock-entrypoint"]
