# LanBeam — local CI pipeline. `make ci` runs everything the GitHub workflow runs.

GO ?= go
STATICCHECK ?= $(GO) run honnef.co/go/tools/cmd/staticcheck@v0.7.0

.PHONY: build fmt vet staticcheck test cover smoke lint-js ci

build:
	$(GO) build ./...

fmt:
	@out=$$(gofmt -l .); if [ -n "$$out" ]; then echo "gofmt needed:"; echo "$$out"; exit 1; fi

vet:
	$(GO) vet ./...

staticcheck:
	$(STATICCHECK) ./...

test:
	$(GO) test -race ./...

cover:
	$(GO) test -race -coverprofile=cover.out ./internal/...
	$(GO) tool cover -func=cover.out | tail -1

smoke:
	node test/qr.test.mjs
	node test/smoke.mjs

lint-js:
	npm exec --yes eslint@9 -- web/js web/sw.js test eslint.config.mjs

ci: fmt vet staticcheck build test lint-js smoke
	@echo "CI green"
