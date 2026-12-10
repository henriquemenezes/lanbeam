# syntax=docker/dockerfile:1

FROM golang:1.22-alpine AS builder
ARG VERSION=dev
WORKDIR /src
COPY go.mod ./
COPY main.go ./
COPY internal ./internal
COPY web ./web
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w -X main.version=${VERSION}" -o /out/lanbeam .

FROM scratch
COPY --from=builder /out/lanbeam /lanbeam
USER 65532:65532
EXPOSE 8443
ENTRYPOINT ["/lanbeam"]
CMD ["-addr", ":8443"]
