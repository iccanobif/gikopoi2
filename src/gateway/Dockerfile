FROM golang:1.27.5 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/media-gateway ./cmd/media-gateway

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/media-gateway /media-gateway
# HTTP API, and the single UDP port all media goes through
EXPOSE 8080 10000/udp
ENTRYPOINT ["/media-gateway"]
