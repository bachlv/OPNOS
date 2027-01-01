import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppShell, type NavSection } from "./app-shell";
import { AdministratorSignIn, getAdministratorSession, type AdministratorSession } from "@/modules/auth/administrator-sign-in";
import { ClientDetailView } from "@/modules/devices/client-detail-view";
import { ClientsView } from "@/modules/devices/clients-view";
import { GatewaysView } from "@/modules/gateways/gateways-view";
import { InterfacesView } from "@/modules/interfaces/interfaces-view";
import { N150Defs } from "@/modules/overview/n150-defs";
import { OverviewView } from "@/modules/overview/overview-view";
import { SettingsView } from "@/modules/settings/settings-view";
import { TimelineView } from "@/modules/timeline/timeline-view";
import { TopologyView } from "@/modules/topology/topology-view";
import { useRouter } from "./use-router";
import { useTelemetry } from "@/lib/use-telemetry";
import type { ClientDetailTab, DeviceInfo, SettingsTab, ThemePreference } from "@/lib/types";

function getInitialThemePref(): ThemePreference {
  try {
    const saved = window.localStorage.getItem("opnos-theme") ??
      window.localStorage.getItem("opnsense-os-theme");
    if (saved === "dark" || saved === "light" || saved === "system") return saved;
    return "system";
  } catch {
    return "system";
  }
}

function getSystemPrefersDark(): boolean {
  try {
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? true;
  } catch {
    return true;
  }
}

export function App() {
  const [themePref, setThemePref] = useState<ThemePreference>(getInitialThemePref);
  const [systemDark, setSystemDark] = useState<boolean>(getSystemPrefersDark);
  const dark = themePref === "system" ? systemDark : themePref === "dark";
  const [status, setStatus] = useState<AdministratorSession | "loading" | "unavailable">("loading");
  const [passwordChanged, setPasswordChanged] = useState(false);
  const sessionRevision = useRef(0);

  useEffect(() => {
    const mql = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mql) return;
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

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
      window.localStorage.setItem("opnos-theme", themePref);
    } catch {
      // ignore storage errors
    }
  }, [dark, themePref]);

  const checkSession = useCallback(async (signal?: AbortSignal) => {
    const revision = sessionRevision.current;
    const session = await getAdministratorSession(signal);
    if (!signal?.aborted && revision === sessionRevision.current) {
      if (session === "authenticated") setPasswordChanged(false);
      setStatus(session);
    }
    return session;
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void checkSession(controller.signal).catch(() => {
      if (!controller.signal.aborted) setStatus("unavailable");
    });
    return () => controller.abort();
  }, [checkSession]);

  const onConnectionLost = useCallback((signal: AbortSignal) => {
    void checkSession(signal).catch(() => {});
  }, [checkSession]);

  const onSignOut = useCallback(async () => {
    const response = await fetch("/api/auth/logout", { method: "POST" });
    if (!response.ok) throw new Error("Sign-out failed.");
    sessionRevision.current += 1;
    setStatus("signed_out");
  }, []);

  const onPasswordChanged = useCallback(() => {
    sessionRevision.current += 1;
    setPasswordChanged(true);
    setStatus("signed_out");
  }, []);

  if (status !== "authenticated") {
    return <AdministratorSignIn status={status} passwordChanged={passwordChanged} onCheckSession={checkSession} />;
  }

  return (
    <Console
      dark={dark}
      themePref={themePref}
      onThemePrefChange={setThemePref}
      onConnectionLost={onConnectionLost}
      onSignOut={onSignOut}
      onPasswordChanged={onPasswordChanged}
    />
  );
}

function Console({ dark, themePref, onThemePrefChange, onConnectionLost, onSignOut, onPasswordChanged }: {
  dark: boolean;
  themePref: ThemePreference;
  onThemePrefChange: (theme: ThemePreference) => void;
  onConnectionLost: (signal: AbortSignal) => void;
  onSignOut: () => Promise<void>;
  onPasswordChanged: () => void;
}) {
  const { route, navigate } = useRouter();
  const [overviewIface, setOverviewIface] = useState<string>("pppoe0");
  const [throughputIfaces, setThroughputIfaces] = useState<string[] | null>(null);
  const telemetry = useTelemetry(onConnectionLost);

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
      if (nextSection === "settings") {
        navigate({ section: "settings", settingsTab: "paired-devices" });
      } else {
        navigate({ section: nextSection });
      }
    },
    [navigate],
  );

  const handleSelectSettingsTab = useCallback(
    (tab: SettingsTab) => {
      navigate({ section: "settings", settingsTab: tab });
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

  const handleOpenClients = useCallback(
    (zone?: string) => {
      navigate({ section: "clients", zone: zone && zone !== "All" ? zone : undefined });
    },
    [navigate],
  );

  const handleChangeZone = useCallback(
    (zone: string) => {
      navigate(
        {
          section: "clients",
          zone: zone !== "All" ? zone : undefined,
          mac: route.mac,
        },
        { replace: true },
      );
    },
    [navigate, route.mac],
  );

  const handleSelectClient = useCallback(
    (dev: Pick<DeviceInfo, "mac">) => {
      navigate({
        section: "clients",
        zone: route.section === "clients" ? route.zone : undefined,
        mac: dev.mac,
      });
    },
    [navigate, route.section, route.zone],
  );

  const handleCloseClient = useCallback(() => {
    navigate({
      section: "clients",
      zone: route.zone,
    });
  }, [navigate, route.zone]);

  const handleChangeClientTab = useCallback(
    (tab: ClientDetailTab) => {
      if (!route.mac) return;
      navigate({
        section: "clients",
        zone: route.zone,
        mac: route.mac,
        tab: tab === "activity" ? "activity" : undefined,
      });
    },
    [navigate, route.mac, route.zone],
  );

  return (
    <>
      <N150Defs />
      <AppShell
        activeSection={route.section}
        onSelectSection={handleSelectSection}
        hello={telemetry.hello}
        system={telemetry.latestTick?.system ?? null}
        transport={telemetry.transport}
        onAdoptAgent={telemetry.adoptAgent}
        onDismissPendingAgent={telemetry.dismissPendingAgent}
        wsConnected={telemetry.wsConnected}
        agentConnected={telemetry.agentConnected}
        paused={telemetry.paused}
        onTogglePaused={telemetry.togglePaused}
        dark={dark}
        onToggleTheme={() => onThemePrefChange(dark ? "light" : "dark")}
        onSignOut={onSignOut}
        fullBleed={
          route.section === "overview" ||
          route.section === "topology" ||
          route.section === "timeline" ||
          route.section === "settings"
        }
      >
        {route.section === "overview" && (
          <OverviewView
            hello={telemetry.hello}
            system={telemetry.latestTick?.system ?? null}
            transport={telemetry.transport}
            agentConnected={telemetry.agentConnected}
            onAdoptAgent={telemetry.adoptAgent}
            interfaces={interfaces}
            gateways={gateways}
            devices={telemetry.devices}
            liveHistory={telemetry.liveHistory}
            history={telemetry.history}
            range={telemetry.range}
            historyLoading={telemetry.historyLoading}
            onChangeRange={telemetry.setRange}
            defaultIface={overviewIface}
            selectedIfaces={throughputIfaces}
            onSelectIfaces={setThroughputIfaces}
            onOpenInterface={handleOpenInterface}
            onOpenGateways={() => handleSelectSection("gateways")}
            onOpenDevices={handleOpenClients}
            onSelectDevice={handleSelectClient}
            onOpenSettings={() => handleSelectSettingsTab("paired-devices")}
          />
        )}

        {route.section === "topology" && (
          <TopologyView
            topology={telemetry.topology}
            devices={telemetry.devices}
            paused={telemetry.paused}
            onRefreshTopology={telemetry.refreshTopology}
            onSelectDevice={handleSelectClient}
            onOpenApSettings={() => handleSelectSettingsTab("access-points")}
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

        {route.section === "clients" &&
          (activeDevice ? (
            <ClientDetailView
              device={activeDevice}
              tab={route.tab ?? "overview"}
              onChangeTab={handleChangeClientTab}
              paused={telemetry.paused}
              onBack={handleCloseClient}
              onOpenTimeline={() => navigate({ section: "timeline", mac: activeDevice.mac })}
              subscribeClientFlows={telemetry.subscribeClientFlows}
              subscribeDnsEvents={telemetry.subscribeDnsEvents}
            />
          ) : (
            <ClientsView
              devices={telemetry.devices}
              selectedMac={selectedDeviceMac}
              zoneFilter={route.zone ?? "All"}
              onChangeZoneFilter={handleChangeZone}
              onSelectDevice={handleSelectClient}
            />
          ))}

        {route.section === "timeline" && (
          <TimelineView
            devices={telemetry.devices}
            mac={route.mac}
            onSelectDevice={(mac) => navigate({ section: "timeline", mac })}
            onBack={() => navigate({ section: "overview" })}
            onOpenActivity={(mac) => navigate({ section: "clients", mac, tab: "activity" })}
          />
        )}

        {route.section === "settings" && (
          <SettingsView
            activeTab={route.settingsTab ?? "paired-devices"}
            onSelectTab={handleSelectSettingsTab}
            onPasswordChanged={onPasswordChanged}
            transport={telemetry.transport}
            aps={telemetry.aps}
            hello={telemetry.hello}
            system={telemetry.latestTick?.system ?? null}
            agentConnected={telemetry.agentConnected}
            wsConnected={telemetry.wsConnected}
            paused={telemetry.paused}
            onTogglePaused={telemetry.togglePaused}
            themePref={themePref}
            onChangeThemePref={onThemePrefChange}
            onAdoptAgent={telemetry.adoptAgent}
            onDismissPendingAgent={telemetry.dismissPendingAgent}
            onRevokeAgent={telemetry.revokeAgent}
            onRefreshTransport={telemetry.refreshTransport}
            onRefreshAps={telemetry.refreshAps}
            onCreateAp={telemetry.createAp}
            onUpdateAp={telemetry.updateAp}
            onDeleteAp={telemetry.deleteAp}
            onTestAp={telemetry.testAp}
          />
        )}
      </AppShell>
    </>
  );
}

export default App;
