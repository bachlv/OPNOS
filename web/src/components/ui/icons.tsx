import {
  Activity01Icon,
  Alert02Icon,
  ArrowDown01Icon,
  ArrowDown02Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowRight02Icon,
  ArrowUp01Icon,
  ArrowUp02Icon,
  CableIcon,
  Calendar03Icon,
  Cancel01Icon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  Copy01Icon,
  Delete02Icon,
  Edit02Icon,
  FilterHorizontalIcon,
  Globe02Icon,
  Gps01Icon,
  HelpCircleIcon,
  HistoryIcon,
  Home01Icon,
  LaptopIcon,
  LockKeyIcon,
  Logout03Icon,
  MinusSignIcon,
  NetworkIcon,
  PauseIcon,
  PlayIcon,
  PlusSignIcon,
  PowerIcon,
  RadioTowerIcon,
  RefreshCwIcon,
  Search01Icon,
  ServerStack01Icon,
  Settings02Icon,
  Share08Icon,
  Shield01Icon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  Tick02Icon,
  Tv01Icon,
  Wifi01Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon, type HugeiconsIconProps, type IconSvgElement } from "@hugeicons/react";
import type { ComponentType } from "react";

type InterfaceIconProps = Omit<HugeiconsIconProps, "icon" | "altIcon">;
export type InterfaceIcon = ComponentType<InterfaceIconProps>;

function actionIcon(icon: IconSvgElement): InterfaceIcon {
  return function ActionIcon(props) {
    return <HugeiconsIcon icon={icon} strokeWidth={2} focusable={false}
      aria-hidden={props["aria-label"] || props["aria-labelledby"] ? undefined : true} {...props} />;
  };
}

export const Activity = actionIcon(Activity01Icon);
export const AlertTriangle = actionIcon(Alert02Icon);
export const ArrowDown = actionIcon(ArrowDown01Icon);
export const ArrowLeft = actionIcon(ArrowLeft01Icon);
export const ArrowRight = actionIcon(ArrowRight01Icon);
export const ArrowUp = actionIcon(ArrowUp01Icon);
export const Cable = actionIcon(CableIcon);
export const CalendarDays = actionIcon(Calendar03Icon);
export const Check = actionIcon(Tick02Icon);
export const CheckCircle2 = actionIcon(CheckmarkCircle02Icon);
export const ChevronDown = actionIcon(ArrowDown02Icon);
export const ChevronRight = actionIcon(ArrowRight02Icon);
export const ChevronUpIcon = actionIcon(ArrowUp02Icon);
export const CircleHelp = actionIcon(HelpCircleIcon);
export const Copy = actionIcon(Copy01Icon);
export const Edit3 = actionIcon(Edit02Icon);
export const Globe = actionIcon(Globe02Icon);
export const History = actionIcon(HistoryIcon);
export const Home = actionIcon(Home01Icon);
export const Laptop = actionIcon(LaptopIcon);
export const LocateFixed = actionIcon(Gps01Icon);
export const Lock = actionIcon(LockKeyIcon);
export const LogOut = actionIcon(Logout03Icon);
export const Minus = actionIcon(MinusSignIcon);
export const Network = actionIcon(NetworkIcon);
export const Pause = actionIcon(PauseIcon);
export const Play = actionIcon(PlayIcon);
export const Plus = actionIcon(PlusSignIcon);
export const Power = actionIcon(PowerIcon);
export const Radio = actionIcon(RadioTowerIcon);
export const RefreshCw = actionIcon(RefreshCwIcon);
export const Search = actionIcon(Search01Icon);
export const Server = actionIcon(ServerStack01Icon);
export const Settings = actionIcon(Settings02Icon);
export const Share2 = actionIcon(Share08Icon);
export const Shield = actionIcon(Shield01Icon);
export const ShieldAlert = actionIcon(ShieldAlertIcon);
export const ShieldCheck = actionIcon(ShieldCheckIcon);
export const SlidersHorizontal = actionIcon(FilterHorizontalIcon);
export const Trash2 = actionIcon(Delete02Icon);
export const Tv = actionIcon(Tv01Icon);
export const Wifi = actionIcon(Wifi01Icon);
export const X = actionIcon(Cancel01Icon);
export const XCircle = actionIcon(CancelCircleIcon);

export { Check as CheckIcon, ChevronDown as ChevronDownIcon, X as XIcon };
