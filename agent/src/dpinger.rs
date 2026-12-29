use std::path::Path;
use std::time::Duration;

use opnsense_shared::{GatewayHealth, GatewaySource, GatewayStatus};
use tokio::io::AsyncReadExt;
use tokio::net::UnixStream;
use tokio::time::timeout;

/// Parses a single `dpinger` status line: `<name> <rtt_us> <stddev_us> <loss_pct>`.
/// Example: `ProtonSG_v4 51854 694 0`
pub fn parse_dpinger_line(line: &str) -> Option<GatewayStatus> {
    let mut parts = line.split_whitespace();
    let name = parts.next()?.to_string();
    let rtt_us: f64 = parts.next()?.parse().ok()?;
    let stddev_us: f64 = parts.next()?.parse().ok()?;
    let loss_pct: f64 = parts.next()?.parse().ok()?;

    let rtt_ms = round3(rtt_us / 1000.0);
    let stddev_ms = round3(stddev_us / 1000.0);
    let status = classify_gateway(rtt_ms, loss_pct);

    Some(GatewayStatus {
        name,
        source: GatewaySource::Dpinger,
        target: None,
        rtt_ms,
        stddev_ms,
        loss_pct: round2(loss_pct),
        status,
    })
}

pub fn classify_gateway(rtt_ms: f64, loss_pct: f64) -> GatewayHealth {
    if loss_pct >= 50.0 || (loss_pct >= 100.0) {
        GatewayHealth::Down
    } else if loss_pct >= 5.0 || rtt_ms >= 250.0 {
        GatewayHealth::Degraded
    } else {
        GatewayHealth::Up
    }
}

/// Scans `dir` (normally `/var/run`) for `dpinger_*.sock` Unix domain sockets,
/// connects with a short timeout, reads their status line, and returns sorted results.
pub async fn collect_dpinger(dir: &str) -> Vec<GatewayStatus> {
    let mut paths = Vec::new();
    let Ok(mut entries) = tokio::fs::read_dir(dir).await else {
        return Vec::new();
    };

    while let Ok(Some(entry)) = entries.next_entry().await {
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if name_str.starts_with("dpinger_") && name_str.ends_with(".sock") {
            paths.push(entry.path());
        }
    }

    paths.sort();

    let mut results = Vec::with_capacity(paths.len());
    for path in paths {
        if let Some(status) = read_dpinger_socket(&path).await {
            results.push(status);
        }
    }
    results
}

async fn read_dpinger_socket(path: &Path) -> Option<GatewayStatus> {
    let io_timeout = Duration::from_millis(350);
    let mut stream = timeout(io_timeout, UnixStream::connect(path))
        .await
        .ok()?
        .ok()?;
    let mut buf = [0u8; 256];
    let n = timeout(io_timeout, stream.read(&mut buf))
        .await
        .ok()?
        .ok()?;
    if n == 0 {
        return None;
    }
    let text = String::from_utf8_lossy(&buf[..n]);
    parse_dpinger_line(text.trim())
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;
    use tokio::net::UnixListener;

    #[test]
    fn parses_real_dpinger_output() {
        let gw = parse_dpinger_line("ProtonSG_v4 51854 694 0\n").unwrap();
        assert_eq!(gw.name, "ProtonSG_v4");
        assert_eq!(gw.source, GatewaySource::Dpinger);
        assert_eq!(gw.rtt_ms, 51.854);
        assert_eq!(gw.stddev_ms, 0.694);
        assert_eq!(gw.loss_pct, 0.0);
        assert_eq!(gw.status, GatewayHealth::Up);
    }

    #[test]
    fn classifies_degraded_and_down() {
        let degraded = parse_dpinger_line("WAN_PPPOE 280000 12000 8").unwrap();
        assert_eq!(degraded.status, GatewayHealth::Degraded);

        let down = parse_dpinger_line("ProtonVN_v4 0 0 100").unwrap();
        assert_eq!(down.status, GatewayHealth::Down);
    }

    #[test]
    fn rejects_malformed_lines() {
        assert!(parse_dpinger_line("").is_none());
        assert!(parse_dpinger_line("only_two 123").is_none());
        assert!(parse_dpinger_line("gw notanumber 10 0").is_none());
    }

    #[tokio::test]
    async fn collects_from_unix_socket() {
        let dir = std::env::temp_dir().join(format!(
            "opnsense_dpinger_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("dpinger_ProtonSG_v4.sock");

        let listener = UnixListener::bind(&sock_path).unwrap();
        let server = tokio::spawn(async move {
            if let Ok((mut conn, _)) = listener.accept().await {
                let _ = conn.write_all(b"ProtonSG_v4 51854 694 0\n").await;
            }
        });

        let gws = collect_dpinger(dir.to_str().unwrap()).await;
        let _ = server.await;
        let _ = std::fs::remove_dir_all(&dir);

        assert_eq!(gws.len(), 1);
        assert_eq!(gws[0].name, "ProtonSG_v4");
        assert_eq!(gws[0].rtt_ms, 51.854);
    }
}
