.PHONY: fmt fmt-check lint typecheck build test pre-push clean

node_modules: package.json package-lock.json
	npm ci
	touch node_modules

fmt: node_modules
	npm run fmt

fmt-check: node_modules
	npm run fmt-check

lint: node_modules
	npm run lint

typecheck: node_modules
	npm run typecheck

build: node_modules
	rm -rf dist
	npm run build

test: node_modules
	npm test

# The examples import the built package.
pre-push: fmt-check build lint typecheck test

clean:
	rm -rf dist node_modules
