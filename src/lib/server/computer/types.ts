/**
 * Flowship 电脑操作（Computer Use）共享类型定义。
 */

export type ComputerPhase =
  | "idle"
  | "running"
  | "paused_by_user"
  | "paused_screen_locked"
  | "awaiting_unlock_confirm"
  | "stopped";

export type ComputerAction =
  | "status"
  | "find_app"
  | "open_app"
  | "windows"
  | "focus"
  | "observe"
  | "invoke"
  | "click"
  | "scroll"
  | "drag"
  | "type_text"
  | "key"
  | "capture"
  | "attach"
  | "wait"
  | "ask"
  | "finish";

export interface ComputerRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ComputerElementNode {
  ref: string;
  role: string;
  title?: string;
  label?: string;
  valuePreview?: string;
  sensitive?: boolean;
  enabled?: boolean;
  bounds?: ComputerRect;
  actions?: string[];
}

export interface ComputerObservation {
  observationId: string;
  generation: number;
  capturedAt: number;
  appName: string;
  bundleId?: string;
  windowId?: number;
  windowTitle: string;
  windowBounds?: ComputerRect;
  elements: ComputerElementNode[];
}

export interface ComputerCaptureMeta {
  captureId: string;
  taskId: string;
  filePath: string;
  url: string;
  width: number;
  height: number;
  sha256: string;
  bytes: number;
  blackFrame: boolean;
  appName: string;
  windowTitle: string;
  createdAt: number;
}

export interface ComputerBridgeState {
  phase: ComputerPhase;
  screenLocked: boolean;
  taskId: string | null;
  runId: string | null;
  generation: number;
  appName: string;
  stepLabel: string;
  reason: string;
  platform: string;
  helperAvailable: boolean;
}

export interface ComputerUiState extends ComputerBridgeState {
  enabled: boolean;
  needsReobserve: boolean;
}

export interface ComputerAuditEntry {
  ts: number;
  taskId: string;
  runId: string;
  action: string;
  appName?: string;
  windowTitle?: string;
  ok: boolean;
  code?: string;
  summary?: string;
}
