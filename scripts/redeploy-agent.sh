#!/bin/sh
# Run over SSH by redeploy.py on the existing FreeBSD agent host.
set -eu
umask 077

action=$1
binary=$2
service_name=$3
release=$4
expected=$5
candidate=$release/candidate
previous=$release/previous

if [ "$(uname -s):$(uname -m)" != FreeBSD:amd64 ]; then
    echo "Expected a FreeBSD amd64 agent host" >&2
    exit 1
fi

envfile=$(sysrc -n "${service_name}_envfile" 2>/dev/null || true)
if [ -z "$envfile" ]; then
    case "$service_name" in
        opnsense_os_agent) envfile=/usr/local/etc/opnsense-os-agent.env ;;
        *)
            envfile=/usr/local/etc/opnos-agent.env
            if [ ! -e "$envfile" ] && [ -r /usr/local/etc/opnsense-os-agent.env ]; then
                envfile=/usr/local/etc/opnsense-os-agent.env
            fi
            ;;
    esac
fi

identity_checksums()
(
    if [ -r "$envfile" ]; then . "$envfile"; fi
    if [ -n "${AGENT_KEY_PATH:-}" ]; then
        test -s "$AGENT_KEY_PATH"
        sha256 "$AGENT_KEY_PATH"
    else
        for key in /usr/local/etc/opnsense-agent.key /usr/local/etc/opnsense-os-agent.key /usr/local/etc/opnos-agent.key; do
            if [ -e "$key" ]; then sha256 "$key"; fi
        done
    fi
)

verify_process()
{
    service "$service_name" status >/dev/null
    procstat -b -a | awk -v exe="$binary" '$NF == exe { found=1 } END { exit !found }'
}

verify_state()
{
    identity_checksums > "$release/current-keys"
    cmp -s "$release/current-keys" "$release/keys"
    sha256 "$envfile" "/usr/local/etc/rc.d/$service_name" > "$release/current-config"
    cmp -s "$release/current-config" "$release/config"
}

install_binary()
{
    source=$1
    install -o "$(stat -f %u "$previous")" -g "$(stat -f %g "$previous")" \
        -m "$(stat -f %Lp "$previous")" "$source" "$release/replacement"
    mv -f "$release/replacement" "$binary"
}

case "$action" in
    stage)
        test -x "$binary" && test ! -L "$binary"
        verify_process
        mkdir -m 700 "$release"
        cp -p "$binary" "$previous"
        sha256 -q "$previous" > "$release/previous.sha"
        identity_checksums > "$release/keys"
        test -s "$release/keys"
        sha256 "$envfile" "/usr/local/etc/rc.d/$service_name" > "$release/config"
        base64 -d > "$candidate"
        test "$(sha256 -q "$candidate")" = "$expected"
        chmod 0700 "$candidate"
        "$candidate" --version | awk '/^opnos-agent / { found=1 } END { exit !found }'
        ;;
    publish)
        test "$(sha256 -q "$candidate")" = "$expected"
        test "$(sha256 -q "$binary")" = "$(cat "$release/previous.sha")"
        verify_state
        service "$service_name" onestop >/dev/null
        install_binary "$candidate"
        service "$service_name" onestart >/dev/null
        ;;
    verify)
        verify_process
        test "$(sha256 -q "$binary")" = "$expected"
        verify_state
        ;;
    rollback)
        test "$(sha256 -q "$previous")" = "$(cat "$release/previous.sha")"
        if service "$service_name" status >/dev/null; then
            service "$service_name" onestop >/dev/null
        fi
        install_binary "$previous"
        service "$service_name" onestart >/dev/null
        verify_process
        verify_state
        ;;
    *)
        exit 2
        ;;
esac
