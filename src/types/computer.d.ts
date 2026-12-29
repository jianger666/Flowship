export interface ComputerPermissionsResult {
  ok: boolean;
  accessibility?: boolean;
  screenRecording?: boolean;
  platform?: string;
  supported?: boolean;
  helperAvailable?: boolean;
  message?: string;
  error?: string;
}

export interface ComputerControlApi {
  checkPermissions: () => Promise<ComputerPermissionsResult>;
  openPermissionSettings: (
    kind: "accessibility" | "screenRecording" | "screen_recording",
  ) => Promise<{ ok: boolean; error?: string; message?: string }>;
  getState: () => Promise<unknown>;
  takeover: () => Promise<{ ok: boolean; state?: unknown; error?: string }>;
  handback: () => Promise<{ ok: boolean; state?: unknown; error?: string }>;
  resumeAfterUnlock: () => Promise<{ ok: boolean; state?: unknown; error?: string }>;
  stop: () => Promise<{ ok: boolean; state?: unknown; error?: string }>;
  onState: (cb: (state: unknown) => void) => () => void;
}

declare global {
  interface Window {
    __computer?: ComputerControlApi;
  }
}
