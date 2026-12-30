import { useCallback, useEffect, useMemo, useState } from "react";
import { AppShell, type NavSection } from "./components/AppShell";
import { DeviceDrawer } from "./components/DeviceDrawer";
import { DevicesView } from "./components/DevicesView";
import { GatewaysView } from "./components/GatewaysView";
import { InterfacesView } from "./components/InterfacesView";
import { N150Defs } from "./components/N150Defs";
import { OverviewView } from "./components/OverviewView";
import { useRouter } from "./hooks/useRouter";
import { useTelemetry } from "./hooks/useTelemetry";
import type { DeviceInfo } from "./types";

function getInitialDark(): boolean {
  try {
    const saved = window.localStorage.getItem("opnsense-os-theme");
    if (saved === "dark") return true;
    if (saved === "light") return false;
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? true;
  } catch {
    return true;
  }
}

export function App() {
  const [dark, setDark] = useState<boolean>(getInitialDark);
  const { route, navigate } = useRouter();
  const [overviewIface, setOverviewIface] = useState<string>("pppoe0");

  const telemetry = useTelemetry();

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", dark);
    root.style.colorScheme = dark ? "dark" : "light";
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      const isDesktop = window.matchMedia?.("(min-width: 768px)").matches;
      meta.setAttribute("content", dark ? "#0d0e11" : isDesktop ? "#ffffff" : "#f4f5f7");
    }
    try {
      window.localStorage.setItem("opnsense-os-theme", dark ? "dark" : "light");
    } catch {
      // ignore storage errors
    }
  }, [dark]);

  const interfaces = telemetry.latestTick?.interfaces ?? [];
  const gateways = telemetry.latestTick?.gateways ?? [];

  // Resolve route.iface (which may be a friendly label like "WAN" or BSD name like "pppoe0")
  const resolvedInterfacesTarget = useMemo(() => {
    const q = route.iface;
    if (q) {
      const match = interfaces.find(
        (i) =>
          i.iface.toLowerCase() === q.toLowerCase() ||
          i.label.toLowerCase() === q.toLowerCase(),
      );
      if (match) return match.iface;
      return q;
    }
    return overviewIface;
  }, [route.iface, interfaces, overviewIface]);

  const selectedDeviceMac = route.mac ?? null;

  const activeDevice: DeviceInfo | null = useMemo(() => {
    if (!selectedDeviceMac) return null;
    return (
      telemetry.devices.find(
        (d) => d.mac.toLowerCase() === selectedDeviceMac.toLowerCase(),
      ) ?? null
    );
  }, [selectedDeviceMac, telemetry.devices]);

  const handleSelectSection = useCallback(
    (nextSection: NavSection) => {
      navigate({ section: nextSection });
    },
    [navigate],
  );

  const handleOpenInterface = useCallback(
    (ifaceOrLabel: string) => {
      const match = interfaces.find(
        (i) =>
          i.iface.toLowerCase() === ifaceOrLabel.toLowerCase() ||
          i.label.toLowerCase() === ifaceOrLabel.toLowerCase(),
      );
      if (match) {
        setOverviewIface(match.iface);
        navigate({ section: "interfaces", iface: match.label });
      } else {
        navigate({ section: "interfaces", iface: ifaceOrLabel });
      }
    },
    [interfaces, navigate],
  );

  const handleSelectIfaceOnInterfacesPage = useCallback(
    (ifaceName: string) => {
      setOverviewIface(ifaceName);
      const match = interfaces.find((i) => i.iface === ifaceName);
      navigate(
        { section: "interfaces", iface: match?.label ?? ifaceName },
        { replace: true },
      );
    },
    [interfaces, navigate],
  );

  const handleOpenDevices = useCallback(
    (zone?: string) => {
      navigate({ section: "devices", zone: zone && zone !== "All" ? zone : undefined });
    },
    [navigate],
  );

  const handleChangeZone = useCallback(
    (zone: string) => {
      navigate(
        {
          section: "devices",
          zone: zone !== "All" ? zone : undefined,
          mac: route.mac,
        },
        { replace: true },
      );
    },
    [navigate, route.mac],
  );

  const handleSelectDevice = useCallback(
    (dev: DeviceInfo) => {
      navigate({
        section: route.section === "devices" ? "devices" : "overview",
        zone: route.section === "devices" ? route.zone : undefined,
        mac: dev.mac,
      });
    },
    [navigate, route.section, route.zone],
  );

  const handleCloseDevice = useCallback(() => {
    navigate(
      {
        section: route.section,
        iface: route.iface,
        zone: route.zone,
      },
      { replace: true },
    );
  }, [navigate, route.section, route.iface, route.zone]);

  return (
    <>
      <N150Defs />
      <AppShell
        activeSection={route.section}
        onSelectSection={handleSelectSection}
        hello={telemetry.hello}
        system={telemetry.latestTick?.system ?? null}
        wsConnected={telemetry.wsConnected}
        agentConnected={telemetry.agentConnected}
        paused={telemetry.paused}
        onTogglePaused={telemetry.togglePaused}
        dark={dark}
        onToggleTheme={() => setDark((d) => !d)}
        fullBleed={route.section === "overview"}
      >
        {route.section === "overview" && (
          <OverviewView
            hello={telemetry.hello}
            system={telemetry.latestTick?.system ?? null}
            interfaces={interfaces}
            gateways={gateways}
            devices={telemetry.devices}
            liveHistory={telemetry.liveHistory}
            history={telemetry.history}
            range={telemetry.range}
            historyLoading={telemetry.historyLoading}
            onChangeRange={telemetry.setRange}
            selectedIface={overviewIface}
            onSelectIface={setOverviewIface}
            onOpenInterface={handleOpenInterface}
            onOpenGateways={() => handleSelectSection("gateways")}
            onOpenDevices={handleOpenDevices}
            onSelectDevice={handleSelectDevice}
          />
        )}

        {route.section === "interfaces" && (
          <InterfacesView
            interfaces={interfaces}
            history={telemetry.history}
            liveHistory={telemetry.liveHistory}
            selectedIface={resolvedInterfacesTarget}
            onSelectIface={handleSelectIfaceOnInterfacesPage}
            range={telemetry.range}
            onChangeRange={telemetry.setRange}
            historyLoading={telemetry.historyLoading}
          />
        )}

        {route.section === "gateways" && (
          <GatewaysView
            gateways={gateways}
            liveHistory={telemetry.liveHistory}
          />
        )}

        {route.section === "devices" && (
          <DevicesView
            devices={telemetry.devices}
            selectedMac={selectedDeviceMac}
            zoneFilter={route.zone ?? "All"}
            onChangeZoneFilter={handleChangeZone}
            onSelectDevice={handleSelectDevice}
          />
        )}
      </AppShell>

      <DeviceDrawer
        device={activeDevice}
        onClose={handleCloseDevice}
      />
    </>
  );
}

export default App;
