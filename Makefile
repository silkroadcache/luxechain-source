# LuxeChain. Run `make help` for the list of targets.

.DEFAULT_GOAL := help
.PHONY: dex-test restart-test help build test lint security clean \
        localnet start evm-test invariant-test explorer faucet faucet-test \
        testnet testnet-start testnet-stop testnet-status testnet-test ceremony-test \
        relayer ibc-test cosmovisor

help: ## Show this help
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-16s %s\n", $$1, $$2}'

# ---------------------------------------------------------------- build & quality

build: ## Build build/luxechaind
	go build -o build/luxechaind ./cmd/luxechaind

test: ## Go unit tests
	go test ./...

lint: ## gofmt, go vet, staticcheck, ShellCheck (if installed), ESLint
	@unformatted="$$(gofmt -l app cmd config)"; if [ -n "$$unformatted" ]; then echo "$$unformatted"; exit 1; fi
	go vet ./...
	GOBIN="$(CURDIR)/build" go install honnef.co/go/tools/cmd/staticcheck@latest
	build/staticcheck ./...
	@if command -v shellcheck >/dev/null; then shellcheck -S info scripts/*.sh deploy/public-node/*.sh; else echo "shellcheck not installed; skipping"; fi
	npm install --silent --no-save --no-package-lock --prefix build/lint eslint@9 @eslint/js@9 globals
	NODE_PATH=build/lint/node_modules build/lint/node_modules/.bin/eslint explorer faucet monitor tests/evm dex/deploy.js dex/test.js

security: ## Go tests, known-vulnerability scan, explorer security tests
	go test ./...
	GOBIN="$(CURDIR)/build" go install golang.org/x/vuln/cmd/govulncheck@latest
	build/govulncheck -scan package ./... || true
	node explorer/test-server.js

clean: ## Remove build output and all local network data
	rm -rf build .localnet .testnet .ibc

# ---------------------------------------------------------------- single-node network

localnet: build ## Create a fresh single-validator network in .localnet/
	scripts/localnet.sh --reset

start: ## Start the local network (Ctrl+C to stop)
	scripts/start.sh

evm-test: ## Ethereum JSON-RPC test against a running local network
	cd tests/evm && npm install --silent && npm test && npm run test:mempool

invariant-test: ## Revert-atomicity (I4) + randomized supply/balance fuzz (I1, I2); ROUNDS/WALLETS/SEED to tune
	cd tests/evm && npm install --silent && npm run test:atomicity && npm run test:fuzz

explorer: ## Block explorer for a running node on http://127.0.0.1:3001
	node explorer/server.js

faucet: ## Testnet faucet on http://127.0.0.1:3002 (needs FAUCET_KEY_FILE; see faucet/README.md)
	cd faucet && npm ci --silent && node server.js

faucet-test: ## Faucet end-to-end test against a running local network
	cd faucet && npm ci --silent && npm test

dex-test: build ## Uniswap v2 with native LUXE on a throwaway chain (needs Foundry)
	cd dex && npm ci --silent && forge build && ./test.sh

restart-test: build ## Ethereum txs still included after node restarts (own throwaway chain)
	cd faucet && npm ci --silent
	scripts/restart-evm-tx-test.sh

# ---------------------------------------------------------------- 4-validator testnet

testnet: build ## Create a 4-validator testnet in .testnet/
	scripts/testnet.sh --reset

testnet-start: ## Start all testnet validators
	scripts/testnet-start.sh

testnet-stop: ## Stop all testnet validators
	scripts/testnet-stop.sh

testnet-status: ## Heights, peers and validator set
	scripts/testnet-status.sh

testnet-test: ## Fault-tolerance test (about 3 minutes)
	scripts/testnet-test.sh

ceremony-test: build ## Genesis ceremony scripts end to end: 3 validators, start, check blocks
	scripts/ceremony-test.sh

# ---------------------------------------------------------------- IBC

COSMOVISOR_VERSION := v1.7.3
cosmovisor: ## Build Cosmovisor (automatic upgrades) into build/cosmovisor
	GOBIN=$(CURDIR)/build go install cosmossdk.io/tools/cosmovisor/cmd/cosmovisor@$(COSMOVISOR_VERSION)

relayer: ## Build the Go relayer (cosmos/relayer v2.6.0) into build/rly
	rm -rf build/relayer-src
	git clone -q --depth 1 --branch v2.6.0 https://github.com/cosmos/relayer.git build/relayer-src
	cd build/relayer-src && go build -o ../rly .
	rm -rf build/relayer-src

ibc-test: build ## Two chains + relayer, end-to-end IBC test (about 3 minutes)
	scripts/ibc-test.sh
