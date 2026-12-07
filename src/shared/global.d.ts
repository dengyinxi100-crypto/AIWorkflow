import type {
  ActionBridge,
  AttachmentsBridge,
  CcSwitchBridge,
  FileBridge,
  LlmBridge,
  ManualBridge,
  PermissionBridge,
  QuotaBridge,
  RoleBridge,
  SettingsBridge,
  ShellBridge,
  WindowBridge,
  WorkspaceBridge,
  WorkflowBridge,
} from "./types";

declare global {
  interface Window {
    aiWorkflow: {
      settings: SettingsBridge;
      roles: RoleBridge;
      quota: QuotaBridge;
      workflow: WorkflowBridge;
      actions: ActionBridge;
      llm: LlmBridge;
      window: WindowBridge;
      shell: ShellBridge;
      manual: ManualBridge;
      permissions: PermissionBridge;
      ccswitch: CcSwitchBridge;
      files: FileBridge;
      workspace: WorkspaceBridge;
      attachments: AttachmentsBridge;
    };
  }
}

export {};
