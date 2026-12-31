use std::collections::{BTreeMap, HashSet};

use opnsense_shared::{DeviceInfo, DeviceStatus, DevicesPayload, PresenceEvent};
use serde::{Deserialize, Serialize};

use crate::db::RETENTION_MS;

const OFFLINE_CONFIRM_MS: i64 = 10_000;
const MAX_OBSERVATION_GAP_MS: i64 = 120_000;

#[derive(Serialize, Deserialize)]
pub(crate) struct Checkpoint {
    source: String,
    timestamp: i64,
    last_complete: Option<i64>,
    devices: BTreeMap<String, Observed>,
}

#[derive(Serialize, Deserialize)]
struct Observed {
    online: bool,
    last_present: i64,
    missing_since: Option<i64>,
    online_since: Option<i64>,
    hostname: Option<String>,
    network: Option<String>,
    ip: Option<String>,
}

impl Observed {
    fn update_metadata(&mut self, device: &DeviceInfo, at: i64) {
        self.last_present = at;
        self.hostname = device.hostname.clone();
        self.network = (!device.iface_label.is_empty()).then(|| device.iface_label.clone());
        self.ip = device
            .ipv4s
            .first()
            .or_else(|| device.ipv6s.first())
            .cloned();
    }

    fn event(&self, mac: &str, ts_unix_ms: i64, online_duration_ms: Option<i64>) -> PresenceEvent {
        PresenceEvent {
            ts_unix_ms,
            mac: mac.to_owned(),
            online: self.online,
            hostname: self.hostname.clone(),
            network: self.network.clone(),
            ip: self.ip.clone(),
            online_duration_ms,
        }
    }
}

impl Checkpoint {
    pub(crate) fn observe(
        mut checkpoint: Option<Self>,
        source: &str,
        snapshot: &DevicesPayload,
        complete: bool,
    ) -> Option<(Self, Vec<PresenceEvent>)> {
        let at = snapshot.ts_unix_ms;
        if checkpoint
            .as_ref()
            .is_some_and(|state| at <= state.timestamp)
        {
            return None;
        }
        let continuous = checkpoint.as_ref().is_some_and(|state| {
            state.source == source
                && state
                    .last_complete
                    .is_some_and(|previous| at.saturating_sub(previous) <= MAX_OBSERVATION_GAP_MS)
        });
        if !continuous {
            if !complete {
                return None;
            }
            checkpoint = None;
        }
        let mut checkpoint = checkpoint.unwrap_or_else(|| Self {
            source: source.to_owned(),
            timestamp: at,
            last_complete: None,
            devices: BTreeMap::new(),
        });
        checkpoint.timestamp = at;
        if complete {
            checkpoint.last_complete = Some(at);
        }

        let online_macs: HashSet<_> = snapshot
            .devices
            .iter()
            .filter(|device| device.status == DeviceStatus::Online)
            .map(|device| device.mac.to_ascii_lowercase())
            .collect();
        let mut events = Vec::new();
        for device in &snapshot.devices {
            let mac = device.mac.to_ascii_lowercase();
            let online = online_macs.contains(&mac);
            if let Some(observed) = checkpoint.devices.get_mut(&mac) {
                if online {
                    observed.update_metadata(device, at);
                    observed.missing_since = None;
                    if !observed.online {
                        observed.online = true;
                        observed.online_since = Some(at);
                        events.push(observed.event(&mac, at, None));
                    }
                } else {
                    observed.last_present = at;
                }
            } else if complete || online {
                // Unknown devices establish a baseline without recording a transition.
                let mut observed = Observed {
                    online,
                    last_present: at,
                    missing_since: None,
                    online_since: None,
                    hostname: None,
                    network: None,
                    ip: None,
                };
                if online {
                    observed.update_metadata(device, at);
                }
                checkpoint.devices.insert(mac, observed);
            }
        }

        for (mac, observed) in &mut checkpoint.devices {
            if !complete {
                observed.missing_since = None;
            } else if observed.online && !online_macs.contains(mac) {
                let missing = *observed.missing_since.get_or_insert(at);
                if at.saturating_sub(missing) >= OFFLINE_CONFIRM_MS {
                    observed.online = false;
                    observed.missing_since = None;
                    let duration = observed
                        .online_since
                        .take()
                        .map(|since| at.saturating_sub(since));
                    events.push(observed.event(mac, at, duration));
                }
            }
        }
        checkpoint
            .devices
            .retain(|_, observed| observed.last_present >= at.saturating_sub(RETENTION_MS));
        Some((checkpoint, events))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Database;

    const MAC: &str = "00:00:5e:00:53:01";
    const OTHER: &str = "00:00:5e:00:53:02";
    const START: i64 = 1_800_000_000_000;

    fn device(mac: &str, online: bool) -> DeviceInfo {
        serde_json::from_value(serde_json::json!({
            "mac": mac, "ipv4s": ["192.168.1.20"], "ipv6s": [],
            "hostname": "nas-01", "iface": "igc0", "iface_label": "LAN",
            "status": if online { "online" } else { "stale" },
        }))
        .unwrap()
    }

    fn observe(db: &Database, secs: i64, complete: Option<bool>, devices: Vec<DeviceInfo>) {
        db.record_presence(
            "test-collector",
            &DevicesPayload {
                ts_unix_ms: START + secs * 1_000,
                presence_complete: complete,
                devices,
            },
        )
        .unwrap();
    }

    #[test]
    fn presence_baseline_partial_absence_and_retries() {
        let db = Database::open(":memory:").unwrap();
        observe(
            &db,
            0,
            Some(true),
            vec![device(MAC, true), device(OTHER, true)],
        );
        observe(&db, 10, Some(true), vec![device(MAC, false)]);
        observe(&db, 10, Some(true), vec![]);
        observe(&db, 20, Some(false), vec![]); // Partial observations reset absence confirmation.
        observe(&db, 30, None, vec![]); // Legacy observations never imply presence completeness.
        observe(&db, 40, Some(true), vec![]);
        observe(&db, 45, Some(true), vec![]);
        assert!(db
            .query_presence(None, None, None, START)
            .unwrap()
            .events
            .is_empty());

        observe(&db, 50, Some(true), vec![device(MAC, false)]);
        observe(&db, 50, Some(true), vec![device(MAC, true)]);
        observe(&db, 49, Some(true), vec![device(MAC, true)]);
        observe(&db, 60, Some(false), vec![device(MAC, true)]);
        observe(&db, 70, Some(true), vec![]);
        observe(&db, 80, Some(true), vec![]);

        let all = db.query_presence(None, None, None, START).unwrap().events;
        assert_eq!(all.len(), 4);
        assert_eq!(all[0].online_duration_ms, Some(20_000));
        assert_eq!(all[0].network.as_deref(), Some("LAN"));
        assert_eq!(all[0].ip.as_deref(), Some("192.168.1.20"));
        assert!(all[1].online);
        assert_eq!(all[1].ts_unix_ms, START + 60_000);
        assert_eq!(all[2].online_duration_ms, None); // Baseline had no observed start.
        let filtered = db
            .query_presence(
                Some(&MAC.to_ascii_uppercase()),
                Some(START + 50_000),
                Some(START + 80_000),
                START,
            )
            .unwrap()
            .events;
        assert_eq!(filtered.len(), 2);
        assert!(filtered.iter().all(|event| event.mac == MAC));
        assert_eq!(db.prune_presence(START + RETENTION_MS + 90_000).unwrap(), 4);
    }

    #[test]
    fn presence_restart_preserves_pending_absence_and_rebaselines_after_long_gap() {
        let path = std::env::temp_dir().join(format!("opnos_presence_{}.db", std::process::id()));
        let db = Database::open(path.to_str().unwrap()).unwrap();
        observe(&db, 0, Some(true), vec![device(MAC, true)]);
        observe(&db, 10, Some(true), vec![]);
        drop(db);

        let db = Database::open(path.to_str().unwrap()).unwrap();
        observe(&db, 20, Some(true), vec![]);
        observe(&db, 21, Some(true), vec![]);
        observe(&db, 200, Some(true), vec![device(MAC, true)]);
        observe(&db, 210, Some(true), vec![device(MAC, true)]);
        let events = db.query_presence(None, None, None, START).unwrap().events;
        assert_eq!(events.len(), 1);
        assert!(!events[0].online);
        assert_eq!(events[0].ts_unix_ms, START + 20_000);
        drop(db);
        std::fs::remove_file(path).unwrap();
    }
}
