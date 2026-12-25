# Go compiles for other machines by itself, so the build is always one of this machine:
#   docker buildx build --platform linux/amd64,linux/arm64 .
FROM --platform=$BUILDPLATFORM golang:1.27-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY msg ./msg
COPY tools ./tools
ARG VERSION=
ARG TARGETOS TARGETARCH
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -ldflags="-s -w -X github.com/lesomnus/flux/msg/api.version=$VERSION" -o /flux ./cmd/flux

FROM gcr.io/distroless/static-debian12:nonroot
# The revision and the version come from .github/workflows/image.yml.
LABEL org.opencontainers.image.source=https://github.com/lesomnus/flux \
	org.opencontainers.image.licenses=Apache-2.0
COPY --from=build /flux /flux
EXPOSE 8080
ENTRYPOINT ["/flux"]
CMD ["serve"]
