import { useEffect, useMemo, useState } from "react";
import { AppShell, type NavSection } from "./components/AppShell";
import { DeviceDrawer } from "./components/DeviceDrawer";
import { DevicesView } from "./components/DevicesView";
import { GatewaysView } from "./components/GatewaysView";
import { InterfacesView } from "./components/InterfacesView";
import { N150Defs } from "./components/N150Defs";
import { OverviewView } from "./components/OverviewView";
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
  const [section, setSection] = useState<NavSection>("overview");
  const [selectedIface, setSelectedIface] = useState<string>("pppoe0");
  const [selectedDeviceMac, setSelectedDeviceMac] = useState<string | null>(null);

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

  const activeDevice: DeviceInfo | null = useMemo(() => {
    if (!selectedDeviceMac) return null;
    return telemetry.devices.find((d) => d.mac === selectedDeviceMac) ?? null;
  }, [selectedDeviceMac, telemetry.devices]);

  const handleOpenInterface = (iface: string) => {
    setSelectedIface(iface);
    setSection("interfaces");
  };

  return (
    <>
      <N150Defs />
      <AppShell
        activeSection={section}
        onSelectSection={setSection}
        hello={telemetry.hello}
        system={telemetry.latestTick?.system ?? null}
        wsConnected={telemetry.wsConnected}
        agentConnected={telemetry.agentConnected}
        paused={telemetry.paused}
        onTogglePaused={telemetry.togglePaused}
        dark={dark}
        onToggleTheme={() => setDark((d) => !d)}
        fullBleed={section === "overview"}
      >
        {section === "overview" && (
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
            selectedIface={selectedIface}
            onSelectIface={setSelectedIface}
            onOpenInterface={handleOpenInterface}
            onOpenGateways={() => setSection("gateways")}
            onOpenDevices={() => setSection("devices")}
            onSelectDevice={(dev) => setSelectedDeviceMac(dev.mac)}
          />
        )}

        {section === "interfaces" && (
          <InterfacesView
            interfaces={interfaces}
            history={telemetry.history}
            liveHistory={telemetry.liveHistory}
            selectedIface={selectedIface}
            onSelectIface={setSelectedIface}
            range={telemetry.range}
            onChangeRange={telemetry.setRange}
            historyLoading={telemetry.historyLoading}
          />
        )}

        {section === "gateways" && (
          <GatewaysView
            gateways={gateways}
            liveHistory={telemetry.liveHistory}
          />
        )}

        {section === "devices" && (
          <DevicesView
            devices={telemetry.devices}
            selectedMac={selectedDeviceMac}
            onSelectDevice={(dev) => setSelectedDeviceMac(dev.mac)}
          />
        )}
      </AppShell>

      <DeviceDrawer
        device={activeDevice}
        onClose={() => setSelectedDeviceMac(null)}
      />
    </>
  );
}

export default App;
