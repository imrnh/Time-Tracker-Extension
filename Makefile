SHELL := /bin/bash
VERSION ?= 0.1.1

.PHONY: test test-service test-extension syntax deb clean

test: test-service test-extension

test-service:
	PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=service python3 -m unittest discover -s tests/service -q

test-extension:
	TZ=UTC gjs -m tests/extension/test_helpers.js
	@for f in extension/extension.js extension/lib/*.js extension/lib/pages/*.js; do \
		node --input-type=module --check < "$$f" || exit 1; \
	done
	@echo "Extension JavaScript syntax OK"

syntax:
	@for f in extension/extension.js extension/lib/*.js extension/lib/pages/*.js; do \
		node --input-type=module --check < "$$f" || exit 1; \
	done
	@echo "Extension JavaScript syntax OK"

deb:
	VERSION=$(VERSION) bash scripts/build-deb.sh

clean:
	rm -rf build dist
