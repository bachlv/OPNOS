.PHONY: test web release-server release-agent release dev-server dev-agent

test:
	cargo test --workspace

web:
	cd web && npm run build

release-server:
	cargo zigbuild --release --target x86_64-unknown-linux-musl -p opnsense-server

release-agent:
	cargo zigbuild --release --target x86_64-unknown-freebsd -p opnsense-agent

release:
	./scripts/build-release.sh

dev-server:
	LISTEN_ADDR=127.0.0.1:8090 DB_PATH=./dev.db AGENT_TOKEN=dev-token WEB_DIR=./web/dist cargo run -p opnsense-server

dev-agent:
	AGENT_SERVER_URL=ws://127.0.0.1:8090/ws/agent AGENT_TOKEN=dev-token cargo run -p opnsense-agent -- --mock
