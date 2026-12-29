NODE ?= node
ROOT = ../..
BIN = $(ROOT)/node_modules/.bin

.PHONY: check test test-browser
check:
	$(BIN)/tsc --noEmit
	$(BIN)/biome check --error-on-warnings .
	$(BIN)/pi-roam plugin check .
test:
	$(NODE) --import @earendil-works/pi-roam/v1/testing/register --test test/*.test.ts
test-browser:
	$(NODE) --import @earendil-works/pi-roam/v1/testing/register --test test/*.integration.ts
