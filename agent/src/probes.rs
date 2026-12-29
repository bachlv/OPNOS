use std::collections::VecDeque;
use std::sync::Arc;
use std::time::{Duration, Instant};

use opnsense_shared::{GatewayHealth, GatewaySource, GatewayStatus};
use tokio::net::TcpStream;
use tokio::sync::{watch, RwLock};
use tokio::time::{interval, timeout};

use crate::config::ProbeTarget;
use crate::dpinger::classify_gateway;

const WINDOW_SIZE: usize = 10;

#[derive(Default)]
struct ProbeWindow {
    samples: VecDeque<Option<f64>>,
}

impl ProbeWindow {
    fn push(&mut self, rtt_ms: Option<f64>) {
        if self.samples.len() >= WINDOW_SIZE {
            self.samples.pop_front();
        }
        self.samples.push_back(rtt_ms);
    }

    fn summarize(&self, name: &str, addr: &str) -> GatewayStatus {
        let total = self.samples.len().max(1) as f64;
        let ok_samples: Vec<f64> = self.samples.iter().filter_map(|&v| v).collect();
        let failures = self.samples.len().saturating_sub(ok_samples.len()) as f64;
        let loss_pct = ((failures / total) * 100.0 * 100.0).round() / 100.0;

        if ok_samples.is_empty() {
            return GatewayStatus {
                name: name.to_string(),
                source: GatewaySource::TcpProbe,
                target: Some(addr.to_string()),
                rtt_ms: 0.0,
                stddev_ms: 0.0,
                loss_pct: 100.0,
                status: GatewayHealth::Down,
            };
        }

        let last_rtt = *ok_samples.last().unwrap_or(&0.0);
        let mean = ok_samples.iter().sum::<f64>() / ok_samples.len() as f64;
        let variance = ok_samples
            .iter()
            .map(|x| {
                let d = x - mean;
                d * d
            })
            .sum::<f64>()
            / ok_samples.len() as f64;
        let stddev_ms = (variance.sqrt() * 1000.0).round() / 1000.0;
        let rtt_ms = (last_rtt * 1000.0).round() / 1000.0;
        let status = classify_gateway(rtt_ms, loss_pct);

        GatewayStatus {
            name: name.to_string(),
            source: GatewaySource::TcpProbe,
            target: Some(addr.to_string()),
            rtt_ms,
            stddev_ms,
            loss_pct,
            status,
        }
    }
}

pub async fn run_probe_loop(
    targets: Vec<ProbeTarget>,
    interval_ms: u64,
    out: Arc<RwLock<Vec<GatewayStatus>>>,
    mut shutdown: watch::Receiver<bool>,
) {
    if targets.is_empty() {
        return;
    }

    let mut windows: Vec<ProbeWindow> = targets.iter().map(|_| ProbeWindow::default()).collect();
    let mut ticker = interval(Duration::from_millis(interval_ms));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    break;
                }
            }
            _ = ticker.tick() => {
                let futs = targets.iter().map(|t| probe_once(&t.addr));
                let results = futures_util::future::join_all(futs).await;

                let mut statuses = Vec::with_capacity(targets.len());
                for ((target, window), rtt) in targets.iter().zip(windows.iter_mut()).zip(results) {
                    window.push(rtt);
                    statuses.push(window.summarize(&target.name, &target.addr));
                }

                let mut guard = out.write().await;
                *guard = statuses;
            }
        }
    }
}

async fn probe_once(addr: &str) -> Option<f64> {
    let start = Instant::now();
    match timeout(Duration::from_millis(2000), TcpStream::connect(addr)).await {
        Ok(Ok(_stream)) => Some(start.elapsed().as_secs_f64() * 1000.0),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probe_window_tracks_loss_and_stddev() {
        let mut w = ProbeWindow::default();
        w.push(Some(10.0));
        w.push(Some(12.0));
        w.push(Some(14.0));
        w.push(None);
        let status = w.summarize("Cloudflare", "1.1.1.1:443");
        assert_eq!(status.name, "Cloudflare");
        assert_eq!(status.loss_pct, 25.0);
        assert_eq!(status.rtt_ms, 14.0);
        assert!(status.stddev_ms > 1.5 && status.stddev_ms < 1.8);
        assert_eq!(status.status, GatewayHealth::Degraded);
    }

    #[test]
    fn probe_window_all_failures_is_down() {
        let mut w = ProbeWindow::default();
        w.push(None);
        w.push(None);
        let status = w.summarize("Google", "8.8.8.8:443");
        assert_eq!(status.loss_pct, 100.0);
        assert_eq!(status.status, GatewayHealth::Down);
    }
}
