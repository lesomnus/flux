FROM golang:1.27-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY msg ./msg
COPY tools ./tools
ARG VERSION=
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w -X github.com/lesomnus/flux/msg/api.version=$VERSION" -o /flux ./cmd/flux

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /flux /flux
EXPOSE 8080
ENTRYPOINT ["/flux"]
CMD ["serve"]
