.PHONY: test web release-server release-agent release dev-server dev-agent

test:
	cargo test --workspace

web:
	cd web && pnpm build

release-server:
	cargo zigbuild --release --target x86_64-unknown-linux-musl -p opnsense-server

release-agent:
	cargo zigbuild --release --target x86_64-unknown-freebsd -p opnsense-agent

release:
	./scripts/build-release.sh

dev-server:
	LISTEN_ADDR=127.0.0.1:8090 DB_PATH=./dev.db SERVER_KEY_PATH=./dev-server.key WEB_DIR=./web/dist WEB_ORIGIN="$${WEB_ORIGIN:-http://localhost:5173}" cargo run -p opnsense-server

dev-agent:
	@if [ -z "$$AGENT_SERVER_PUBKEY" ]; then \
		echo "Set AGENT_SERVER_PUBKEY from dev-server logs or the signed-in console"; \
		exit 1; \
	fi
	AGENT_SERVER_URL=ws://127.0.0.1:8090/ws/agent AGENT_KEY_PATH=./dev-agent.key cargo run -p opnsense-agent -- --mock
