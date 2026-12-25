# syntax=docker/dockerfile:1

# The control plane as an image: one binary, called `flux-control` so that it is
# not mistaken for the message server's `flux`.
#
#   docker build -t flux-control control
#
# It builds what is committed and generates nothing. The console is not among it
# (docs/console.md); with it, already built:
#
#   docker build -t flux-control --build-context console=console/dist control

# What `--build-context console=` stands in for.
FROM scratch AS console

FROM golang:1.27 AS build
ENV GOTOOLCHAIN=auto CGO_ENABLED=0
WORKDIR /src
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY . .
ARG VERSION=
ARG REVISION=
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
	go build -trimpath -tags grpcnotrace \
	-ldflags "-s -w -X github.com/lesomnus/payday/version.version=${VERSION} -X github.com/lesomnus/payday/version.revision=${REVISION}" \
	-o /out/flux-control ./cmd/flux

FROM gcr.io/distroless/static-debian13:nonroot
COPY --from=build /out/flux-control /usr/local/bin/flux-control
COPY --from=console / /usr/share/flux/console/
# The configuration is not in here: `flux.yaml` of the working directory, or
# `--config`, and the environment (`FLUX_…`) over either.
ENTRYPOINT ["/usr/local/bin/flux-control"]
CMD ["serve"]
