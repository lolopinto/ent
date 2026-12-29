ARG GOLANG_VERSION=v0.3.12
ARG AUTO_SCHEMA_VERSION=0.0.44
ARG NODE_VERSION=24
# An omitted minimum is selected by check-node-version.sh.
ARG NODE_MIN_VERSION
ARG BUN_VERSION=1.4.4
ARG DOCKER_TAG=v0.3.16

# get and install tsent
FROM --platform=$BUILDPLATFORM golang:1.26.12-trixie@sha256:b2c8c53becd3d01a624909c470eb30447fd04bbdd6785b24dfc6ec9842f73045 AS golang-image
ARG GOLANG_VERSION
ARG DOCKER_TAG
ENV GOPATH=/root/go
ENV GOBIN=/root/go/bin
ENV PATH=$PATH:/root/go/bin
ARG TARGETOS TARGETARCH
# TODO go install works on its own but not the mounts with "read-only file system"
# RUN --mount=target=. \
# --mount=type=cache,target=/root/.cache/go-build \
# --mount=type=cache,target=/go/pkg \
# go-sqlite3 needs CGO even when Go cross-compiles for the other image architecture.
RUN apt-get update && \
  apt-get install -y --no-install-recommends gcc-aarch64-linux-gnu gcc-x86-64-linux-gnu libc6-dev-arm64-cross libc6-dev-amd64-cross && \
  rm -rf /var/lib/apt/lists/*
RUN case "$TARGETARCH" in \
    amd64) export CC=x86_64-linux-gnu-gcc ;; \
    arm64) export CC=aarch64-linux-gnu-gcc ;; \
    *) echo "unsupported target architecture: $TARGETARCH" >&2; exit 1 ;; \
  esac && \
  env -u GOBIN CGO_ENABLED=1 GOOS=$TARGETOS GOARCH=$TARGETARCH go install -ldflags="-X 'github.com/lolopinto/ent/internal/build_info.DockerVersion=$DOCKER_TAG' -X 'github.com/lolopinto/ent/internal/build_info.Time=$(date)'" github.com/lolopinto/ent/tsent@$GOLANG_VERSION && \
  if [ -f "/root/go/bin/${TARGETOS}_${TARGETARCH}/tsent" ]; then mv "/root/go/bin/${TARGETOS}_${TARGETARCH}/tsent" /root/go/bin/tsent; fi

# get and install auto_schema
FROM python:3.12.15-trixie@sha256:0d0db5b17f11b1b7d1aafa74ceadaa64ba0944b267ff6fc22008a197acd6b9ad AS python-image
ARG AUTO_SCHEMA_VERSION
RUN python -m venv /opt/venv
# Make sure we use the virtualenv
ENV PATH=/opt/venv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

RUN python3 -m pip install --no-cache-dir --upgrade pip==26.2.2 certifi==2026.10.19 && \
  python3 -m pip install --no-cache-dir auto_schema==$AUTO_SCHEMA_VERSION
#RUN python3 -m pip install --index-url https://test.pypi.org/simple/ --extra-index-url https://pypi.org/simple/ auto_schema_test==$AUTO_SCHEMA_VERSION

# The tools image omits the Go module cache.
# Fail before publishing if the pinned CLI still needs templates on disk.
FROM golang-image AS tools-cli
ARG GOLANG_VERSION
RUN cd "/root/go/pkg/mod/github.com/lolopinto/ent@$GOLANG_VERSION" && \
  go list -find -json=EmbedFiles ./internal/db ./internal/graphql ./internal/tscode ./tsent/cmd/generateschema ./ts > /tmp/embedded && \
  for file in db_schema.tmpl generate_schema.tmpl base.tmpl schema.tmpl biome.json; do \
    grep -Fq "\"$file\"" /tmp/embedded || { echo "tools requires a tsent release with embedded $file" >&2; exit 1; }; \
  done

# Copy these into a compatible Python 3.12 image with libpq. No runtime is included.
FROM scratch AS tools
LABEL org.opencontainers.image.description="Copy tsent and /opt/venv into a Python 3.12 Debian trixie image with libpq"
LABEL org.opencontainers.image.source="https://github.com/lolopinto/ent"
COPY --from=tools-cli /root/go/bin/tsent /root/go/bin/tsent
COPY --from=python-image /opt/venv /opt/venv

# final image needs to be python-based to have auto-schema work
FROM python:3.12.15-trixie@sha256:0d0db5b17f11b1b7d1aafa74ceadaa64ba0944b267ff6fc22008a197acd6b9ad AS final-image
ARG GOLANG_VERSION
ARG NODE_VERSION
ARG NODE_MIN_VERSION
ARG BUN_VERSION
ARG TARGETARCH

ENV GOPATH=/root/go
ENV GOBIN=/root/go/bin
ENV BUN_INSTALL=/opt/bun
ENV PATH=/opt/bun/bin:/root/go/bin:/opt/venv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# this is associating this image with this repo
LABEL org.opencontainers.image.source="https://github.com/lolopinto/ent"

COPY check-node-version.sh /usr/local/bin/check-node-version.sh

# install node and dependencies
# TODO platform specific stuff in the node layers here...
RUN \
  apt-get update && \
  # wget and gnupg are dependencies needed below
  # libpq-dev for libpq
  apt-get install -y --no-install-recommends \
  wget gnupg libpq-dev curl ca-certificates ripgrep unzip && \
  mkdir -p /etc/apt/keyrings && \
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key -o /tmp/nodesource.asc && \
  echo "b42e0321dabdc24e892115da705cf061167eac12a317f23d329862d0aa0a271d  /tmp/nodesource.asc" | sha256sum -c - && \
  gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg /tmp/nodesource.asc && \
  rm /tmp/nodesource.asc && \
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_$NODE_VERSION.x nodistro main" | tee /etc/apt/sources.list.d/nodesource.list && \
  apt-get update && \
  apt-get install nodejs -yqq && \
  sh /usr/local/bin/check-node-version.sh "$NODE_VERSION" "$NODE_MIN_VERSION" && \
  # Node 22 ships npm 10. Match the newer toolchain without downgrading future releases.
  if dpkg --compare-versions "$(npm --version)" lt 11.21.3; then npm install -g --ignore-scripts npm@11.21.3; fi && \
  npm install -g yarn@1.22.22 && \
  apt-get autoremove wget -yqq && \
  rm -rf /var/lib/apt/lists/*

COPY install-bun.sh /usr/local/bin/install-bun.sh
RUN sh /usr/local/bin/install-bun.sh "$BUN_VERSION" "$TARGETARCH"

RUN python3 -m pip install --no-cache-dir --upgrade pip==26.2.2 certifi==2026.10.19

# these next ones are not included in slim variants

RUN apt update && apt --assume-yes install zsh && \
  rm -rf /var/lib/apt/lists/*
# The pinned tsent v0.3.12 still launches ts-node-script for Node codegen.
RUN npm install -g typescript@5.3.2 ts-node@11.0.0-beta.1 @biomejs/biome@2.4.7 prettier@3.8.3

COPY swc-tools/package.json swc-tools/package-lock.json /opt/ent-swc/
RUN npm ci --prefix /opt/ent-swc --ignore-scripts --no-audit --no-fund
ENV PATH="$PATH:/opt/ent-swc/node_modules/.bin"

WORKDIR /app
# Match the CLI compiler. The legacy SWC register cannot use TypeScript 7.
RUN npm install --save-dev typescript@5.3.2 tsconfig-paths@4.2.0 @swc-node/register@1.6.8

COPY --from=golang-image /root/go/bin/tsent /root/go/bin/tsent
# NOTE: if ever debugging in docker image, code is at 
# /opt/venv/lib/python3.8/site-packages/auto_schema/
COPY --from=python-image /opt/venv /opt/venv
# RUN alias auto_schema=auto_schema_test
COPY --from=golang-image /root/go/pkg/mod/github.com/lolopinto/ent@$GOLANG_VERSION /root/go/pkg/mod/github.com/lolopinto/ent@$GOLANG_VERSION

CMD ["node"]
