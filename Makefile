.PHONY: help install build lint test format format-check video sync-project sync-asset
.PHONY: token-create token-list token-revoke

export PROJECT ASSET
VIDEO_ARGS ?= --help
TOKEN_ENV ?= local
TOKEN_SCOPE ?= read
TOKEN_DAYS ?= 30
export TOKEN_ENV TOKEN_NAME TOKEN_SCOPE TOKEN_DAYS TOKEN_ID

help:
	@printf '%s\n' \
		'make install                    Install workspace dependencies' \
		'make build                      Build all packages' \
		'make lint                       Run ESLint' \
		'make test                       Run tests with coverage' \
		'make format                     Format files with Prettier' \
		'make format-check               Check formatting' \
		'make video [VIDEO_ARGS=...]      Run the Video Factory CLI (defaults to --help)' \
		'make sync-project PROJECT=<id>  Upload one project to the Data API' \
		'make sync-asset ASSET=<path>     Upload a file or directory under assets/' \
		'make token-create TOKEN_NAME=<name> [TOKEN_SCOPE=read|write] [TOKEN_DAYS=30]' \
		'make token-list                  List Data API tokens' \
		'make token-revoke TOKEN_ID=<id>   Revoke a Data API token' \
		'Token targets use local D1 by default. Set TOKEN_ENV=remote for production.'

install:
	pnpm install --frozen-lockfile

build:
	pnpm run build

lint:
	pnpm run lint

test:
	pnpm test

format:
	pnpm run format

format-check:
	pnpm run format:check

video:
	@./bin/video $(VIDEO_ARGS)

sync-project:
	@test -n "$$PROJECT" || { echo 'Usage: make sync-project PROJECT=<id>' >&2; exit 2; }
	pnpm data:sync project "$$PROJECT"

sync-asset:
	@test -n "$$ASSET" || { echo 'Usage: make sync-asset ASSET=<path>' >&2; exit 2; }
	pnpm data:sync asset "$$ASSET"

token-create:
	@test -n "$$TOKEN_NAME" || { echo 'Usage: make token-create TOKEN_NAME=<name>' >&2; exit 2; }
	@cd ../website && node services/data-api/token.mjs "--$$TOKEN_ENV" create "$$TOKEN_NAME" "$$TOKEN_SCOPE" "$$TOKEN_DAYS"

token-list:
	@cd ../website && node services/data-api/token.mjs "--$$TOKEN_ENV" list

token-revoke:
	@test -n "$$TOKEN_ID" || { echo 'Usage: make token-revoke TOKEN_ID=<id>' >&2; exit 2; }
	@cd ../website && node services/data-api/token.mjs "--$$TOKEN_ENV" revoke "$$TOKEN_ID"
