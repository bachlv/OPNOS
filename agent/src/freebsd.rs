#![cfg(target_os = "freebsd")]

use std::collections::HashMap;
use std::ffi::{CStr, CString};
use std::mem;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::ptr;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use opnsense_shared::{HelloPayload, InterfaceRate, SystemSnapshot};

use crate::math::{
    compute_cpu_delta, compute_interface_rate, format_ipv6_prefix, CpuTicks, RawIfCounters,
};

#[repr(C)]
#[derive(Default)]
struct FreeBsdLoadAvg {
    ldavg: [u32; 3],
    fscale: libc::c_long,
}

const LINK_STATE_UP: u8 = 2;

pub struct FreeBsdCollector {
    prev_cpu: Option<CpuTicks>,
    prev_ifaces: HashMap<String, RawIfCounters>,
    prev_sample_time: Option<Instant>,
    boot_time_unix: i64,
    total_mem_bytes: u64,
}

impl FreeBsdCollector {
    pub fn new() -> Self {
        let boot_time_unix = read_boottime().unwrap_or(0);
        let total_mem_bytes = read_sysctl_u64("hw.physmem").unwrap_or(0);
        let prev_cpu = read_cp_time();
        let (prev_ifaces, _, _) = read_if_snapshot("pppoe0", "igc0");
        Self {
            prev_cpu,
            prev_ifaces,
            prev_sample_time: Some(Instant::now()),
            boot_time_unix,
            total_mem_bytes,
        }
    }

    pub fn collect_hello(&self) -> HelloPayload {
        let hostname = read_hostname().unwrap_or_else(|| "opnsense".to_string());
        let ostype = read_sysctl_string("kern.ostype").unwrap_or_else(|| "FreeBSD".to_string());
        let osrelease = read_sysctl_string("kern.osrelease").unwrap_or_else(|| "unknown".to_string());
        let os_version = format!("{} {}", ostype, osrelease);
        let cpu_model = read_sysctl_string("hw.model").unwrap_or_else(|| "Unknown CPU".to_string());
        let cpu_cores = read_sysctl_u32("hw.ncpu").unwrap_or(1);

        HelloPayload {
            agent_version: env!("CARGO_PKG_VERSION").to_string(),
            hostname,
            os_version,
            cpu_model,
            cpu_cores,
            total_mem_bytes: self.total_mem_bytes,
            boot_time_unix: self.boot_time_unix,
        }
    }

    pub fn collect_system_and_interfaces(
        &mut self,
        configured_ifaces: &[(String, String)],
    ) -> (SystemSnapshot, Vec<InterfaceRate>) {
        let now = Instant::now();
        let elapsed_secs = self
            .prev_sample_time
            .map(|t| now.duration_since(t).as_secs_f64())
            .unwrap_or(1.0)
            .max(0.05);

        // CPU
        let curr_cpu = read_cp_time().unwrap_or_default();
        let cpu_pct = match self.prev_cpu {
            Some(prev) => compute_cpu_delta(prev, curr_cpu),
            None => compute_cpu_delta(curr_cpu, curr_cpu),
        };
        self.prev_cpu = Some(curr_cpu);

        // Load avg
        let (load_1m, load_5m, load_15m) = read_loadavg().unwrap_or((0.0, 0.0, 0.0));

        // Memory via vm.stats.vm.*
        let page_size = read_sysctl_u32("vm.stats.vm.v_page_size").unwrap_or(4096) as u64;
        let page_count = read_sysctl_u32("vm.stats.vm.v_page_count").unwrap_or(0) as u64;
        let free_count = read_sysctl_u32("vm.stats.vm.v_free_count").unwrap_or(0) as u64;
        let inactive_count = read_sysctl_u32("vm.stats.vm.v_inactive_count").unwrap_or(0) as u64;
        let wire_count = read_sysctl_u32("vm.stats.vm.v_wire_count").unwrap_or(0) as u64;
        let active_count = read_sysctl_u32("vm.stats.vm.v_active_count").unwrap_or_else(|| {
            page_count.saturating_sub(free_count + inactive_count + wire_count) as u32
        }) as u64;

        let mem_total_bytes = if self.total_mem_bytes > 0 {
            self.total_mem_bytes
        } else {
            page_count.saturating_mul(page_size)
        };
        let mem_free_bytes = free_count.saturating_mul(page_size);
        let mem_inactive_bytes = inactive_count.saturating_mul(page_size);
        let mem_wired_bytes = wire_count.saturating_mul(page_size);
        let mem_active_bytes = active_count.saturating_mul(page_size);
        let mem_used_bytes = mem_active_bytes
            .saturating_add(mem_wired_bytes)
            .min(mem_total_bytes);

        let now_unix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let uptime_secs = now_unix.saturating_sub(self.boot_time_unix).max(0) as u64;

        // Interfaces & WAN addresses via getifaddrs
        let wan_iface = configured_ifaces
            .iter()
            .find(|(_, label)| label.eq_ignore_ascii_case("WAN"))
            .map(|(iface, _)| iface.as_str())
            .unwrap_or("pppoe0");
        let lan_iface = configured_ifaces
            .iter()
            .find(|(_, label)| label.eq_ignore_ascii_case("LAN"))
            .map(|(iface, _)| iface.as_str())
            .unwrap_or("igc0");
        let (curr_ifaces, wan_ipv4, wan_ipv6_prefix) = read_if_snapshot(wan_iface, lan_iface);

        let system = SystemSnapshot {
            cpu_total_pct: cpu_pct.total,
            cpu_user_pct: cpu_pct.user,
            cpu_nice_pct: cpu_pct.nice,
            cpu_sys_pct: cpu_pct.sys,
            cpu_intr_pct: cpu_pct.intr,
            cpu_idle_pct: cpu_pct.idle,
            load_1m,
            load_5m,
            load_15m,
            mem_total_bytes,
            mem_used_bytes,
            mem_active_bytes,
            mem_wired_bytes,
            mem_inactive_bytes,
            mem_free_bytes,
            uptime_secs,
            wan_ipv4,
            wan_ipv6_prefix,
        };

        let mut rates = Vec::with_capacity(configured_ifaces.len());
        for (iface, label) in configured_ifaces {
            if let Some(curr) = curr_ifaces.get(iface) {
                let prev = self.prev_ifaces.get(iface);
                rates.push(compute_interface_rate(iface, label, prev, curr, elapsed_secs));
            }
        }

        self.prev_ifaces = curr_ifaces;
        self.prev_sample_time = Some(now);

        (system, rates)
    }
}

fn read_hostname() -> Option<String> {
    let mut buf = [0u8; 256];
    let rc = unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
    if rc != 0 {
        return None;
    }
    let nul = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    Some(String::from_utf8_lossy(&buf[..nul]).trim().to_string())
}

fn read_sysctl_raw(name: &str) -> Option<Vec<u8>> {
    let cname = CString::new(name).ok()?;
    let mut len: libc::size_t = 0;
    let rc = unsafe {
        libc::sysctlbyname(
            cname.as_ptr(),
            ptr::null_mut(),
            &mut len,
            ptr::null(),
            0,
        )
    };
    if rc != 0 || len == 0 {
        return None;
    }
    let mut buf = vec![0u8; len];
    let rc = unsafe {
        libc::sysctlbyname(
            cname.as_ptr(),
            buf.as_mut_ptr() as *mut libc::c_void,
            &mut len,
            ptr::null(),
            0,
        )
    };
    if rc != 0 {
        return None;
    }
    buf.truncate(len);
    Some(buf)
}

fn read_sysctl_string(name: &str) -> Option<String> {
    let buf = read_sysctl_raw(name)?;
    let nul = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    Some(String::from_utf8_lossy(&buf[..nul]).trim().to_string())
}

fn read_sysctl_u32(name: &str) -> Option<u32> {
    let buf = read_sysctl_raw(name)?;
    if buf.len() == 4 {
        Some(u32::from_ne_bytes(buf[..4].try_into().ok()?))
    } else if buf.len() == 8 {
        Some(u64::from_ne_bytes(buf[..8].try_into().ok()?) as u32)
    } else {
        None
    }
}

fn read_sysctl_u64(name: &str) -> Option<u64> {
    let buf = read_sysctl_raw(name)?;
    if buf.len() == 8 {
        Some(u64::from_ne_bytes(buf[..8].try_into().ok()?))
    } else if buf.len() == 4 {
        Some(u32::from_ne_bytes(buf[..4].try_into().ok()?) as u64)
    } else {
        None
    }
}

fn read_boottime() -> Option<i64> {
    let cname = CString::new("kern.boottime").ok()?;
    let mut tv: libc::timeval = unsafe { mem::zeroed() };
    let mut len = mem::size_of::<libc::timeval>();
    let rc = unsafe {
        libc::sysctlbyname(
            cname.as_ptr(),
            (&mut tv as *mut libc::timeval) as *mut libc::c_void,
            &mut len,
            ptr::null(),
            0,
        )
    };
    if rc == 0 {
        Some(tv.tv_sec as i64)
    } else {
        None
    }
}

fn read_loadavg() -> Option<(f64, f64, f64)> {
    let cname = CString::new("vm.loadavg").ok()?;
    let mut la = FreeBsdLoadAvg::default();
    let mut len = mem::size_of::<FreeBsdLoadAvg>();
    let rc = unsafe {
        libc::sysctlbyname(
            cname.as_ptr(),
            (&mut la as *mut FreeBsdLoadAvg) as *mut libc::c_void,
            &mut len,
            ptr::null(),
            0,
        )
    };
    if rc != 0 || la.fscale <= 0 {
        return None;
    }
    let scale = la.fscale as f64;
    let r = |v: u32| ((v as f64 / scale) * 100.0).round() / 100.0;
    Some((r(la.ldavg[0]), r(la.ldavg[1]), r(la.ldavg[2])))
}

fn read_cp_time() -> Option<CpuTicks> {
    let cname = CString::new("kern.cp_time").ok()?;
    let mut raw: [libc::c_long; 5] = [0; 5];
    let mut len = mem::size_of_val(&raw);
    let rc = unsafe {
        libc::sysctlbyname(
            cname.as_ptr(),
            raw.as_mut_ptr() as *mut libc::c_void,
            &mut len,
            ptr::null(),
            0,
        )
    };
    if rc != 0 {
        return None;
    }
    Some(CpuTicks {
        user: raw[0].max(0) as u64,
        nice: raw[1].max(0) as u64,
        sys: raw[2].max(0) as u64,
        intr: raw[3].max(0) as u64,
        idle: raw[4].max(0) as u64,
    })
}

fn read_if_snapshot(
    wan_iface: &str,
    lan_iface: &str,
) -> (HashMap<String, RawIfCounters>, Option<String>, Option<String>) {
    let mut out = HashMap::new();
    let mut wan_ipv4: Option<String> = None;
    let mut lan_v6_prefix: Option<String> = None;
    let mut wan_v6_prefix: Option<String> = None;
    let mut any_v6_prefix: Option<String> = None;

    let mut ifap: *mut libc::ifaddrs = ptr::null_mut();
    let rc = unsafe { libc::getifaddrs(&mut ifap) };
    if rc != 0 || ifap.is_null() {
        return (out, None, None);
    }

    let mut curr = ifap;
    while !curr.is_null() {
        unsafe {
            let ifa = &*curr;
            if !ifa.ifa_addr.is_null() && !ifa.ifa_name.is_null() {
                if let Ok(name) = CStr::from_ptr(ifa.ifa_name).to_str() {
                    let family = (*ifa.ifa_addr).sa_family as i32;
                    if family == libc::AF_LINK && !ifa.ifa_data.is_null() {
                        let data = &*(ifa.ifa_data as *const libc::if_data);
                        let flags_up = (ifa.ifa_flags & (libc::IFF_UP as u32)) != 0;
                        // Tunnel interfaces (wg, tailscale, pppoe) may report LINK_STATE_UNKNOWN (0) while UP.
                        let link_up = flags_up
                            && (data.ifi_link_state == LINK_STATE_UP || data.ifi_link_state == 0);
                        out.insert(
                            name.to_string(),
                            RawIfCounters {
                                rx_bytes: data.ifi_ibytes,
                                tx_bytes: data.ifi_obytes,
                                rx_packets: data.ifi_ipackets,
                                tx_packets: data.ifi_opackets,
                                rx_errors: data.ifi_ierrors,
                                tx_errors: data.ifi_oerrors,
                                rx_drops: data.ifi_iqdrops,
                                tx_drops: data.ifi_oqdrops,
                                link_up,
                            },
                        );
                    } else if family == libc::AF_INET && name == wan_iface && wan_ipv4.is_none() {
                        let sin = &*(ifa.ifa_addr as *const libc::sockaddr_in);
                        let ip = Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
                        if !ip.is_loopback() && !ip.is_link_local() && !ip.is_unspecified() {
                            wan_ipv4 = Some(ip.to_string());
                        }
                    } else if family == libc::AF_INET6 {
                        let sin6 = &*(ifa.ifa_addr as *const libc::sockaddr_in6);
                        let ip6 = Ipv6Addr::from(sin6.sin6_addr.s6_addr);
                        let prefix_len = if !ifa.ifa_netmask.is_null() {
                            let mask6 = &*(ifa.ifa_netmask as *const libc::sockaddr_in6);
                            u128::from_be_bytes(mask6.sin6_addr.s6_addr).leading_ones() as u8
                        } else {
                            64
                        };
                        if let Some(prefix) = format_ipv6_prefix(ip6, prefix_len) {
                            if name == lan_iface && lan_v6_prefix.is_none() {
                                lan_v6_prefix = Some(prefix);
                            } else if name == wan_iface && wan_v6_prefix.is_none() {
                                wan_v6_prefix = Some(prefix);
                            } else if any_v6_prefix.is_none() {
                                any_v6_prefix = Some(prefix);
                            }
                        }
                    }
                }
            }
            curr = ifa.ifa_next;
        }
    }

    unsafe {
        libc::freeifaddrs(ifap);
    }

    let wan_ipv6_prefix = lan_v6_prefix.or(wan_v6_prefix).or(any_v6_prefix);
    (out, wan_ipv4, wan_ipv6_prefix)
}
