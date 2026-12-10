# LanBeam — local CI pipeline. `make ci` runs everything the GitHub workflow runs.

GO ?= go
STATICCHECK ?= $(GO) run honnef.co/go/tools/cmd/staticcheck@v0.7.0
VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
DIST := dist/proxmox

.PHONY: build fmt vet staticcheck test cover smoke lint-js ci proxmox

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
	node test/crypto.test.mjs
	node test/qr.test.mjs
	node test/smoke.mjs

lint-js:
	npm exec --yes eslint@9 -- web/js web/sw.js test eslint.config.mjs

ci: fmt vet staticcheck build test lint-js smoke
	@echo "CI green"

# Build self-contained binaries for Proxmox LXC (amd64 + arm64) and package
# them as tar.gz archives ready to be served or uploaded to GitHub Releases.
# The install script in install/lanbeam-install.sh can fetch these directly,
# removing the need for a Go toolchain inside the container.
#
# Output: dist/proxmox/lanbeam-<version>-linux-{amd64,arm64}.tar.gz
proxmox:
	@echo "Building LanBeam $(VERSION) for Proxmox (linux/amd64 + linux/arm64)..."
	@mkdir -p $(DIST)
	@for arch in amd64 arm64; do \
		echo "  -> linux/$$arch"; \
		CGO_ENABLED=0 GOOS=linux GOARCH=$$arch \
			$(GO) build -trimpath -ldflags="-s -w -X main.version=$(VERSION)" \
			-o $(DIST)/lanbeam-$$arch .; \
		tar -C $(DIST) -czf $(DIST)/lanbeam-$(VERSION)-linux-$$arch.tar.gz lanbeam-$$arch; \
		ln -sf lanbeam-$(VERSION)-linux-$$arch.tar.gz $(DIST)/lanbeam-dev-linux-$$arch.tar.gz; \
		rm $(DIST)/lanbeam-$$arch; \
	done
	@echo "Done. Archives in $(DIST)/:"
	@ls -lh $(DIST)/
	@echo ""
	@echo "Local test — serve repo root and run from Proxmox host:"
	@ip=$$(ip route get 1.1.1.1 2>/dev/null \
	       | awk '{for(i=1;i<=NF;i++) if($$i=="src"){print $$(i+1);exit}}'); \
	 echo "  1. python3 -m http.server 8000   # from repo root"; \
	 echo "  2. On Proxmox host:"; \
	 echo "     LANBEAM_BASE_URL=http://$$ip:8000 bash <(curl -fsSL http://$$ip:8000/ct/lanbeam-dev.sh)"
