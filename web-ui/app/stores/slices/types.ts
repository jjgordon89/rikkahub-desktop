import type { Settings, UIMessagePart } from "~/types";

export interface Draft {
  text: string;
  parts: UIMessagePart[];
}

export interface SettingsSlice {
  settings: Settings | null;
  setSettings: (settings: Settings) => void;
}

export interface ChatInputSlice {
  drafts: Record<string, Draft>;
  // Global upload busy flag shared by chat-input and global-drop-zone to coordinate UI and prevent concurrent uploads.
  uploading: boolean;
  setUploading: (uploading: boolean) => void;
  // Upload progress percentage (0-100), or null when idle; drives the upload chip progress ring.
  uploadProgress: number | null;
  setUploadProgress: (progress: number | null) => void;
  // Set of draft attachment fileIds currently being parsed (written by ExtractionBadge polling,
  // read by the send gate to disable sending until parsing finishes).
  parsingFileIds: number[];
  setPartParsing: (fileId: number, parsing: boolean) => void;
  setText: (conversationId: string, text: string) => void;
  addParts: (conversationId: string, parts: UIMessagePart[]) => void;
  removePartAt: (conversationId: string, index: number) => void;
  clearDraft: (conversationId: string) => void;
  isEmpty: (conversationId: string) => boolean;
  getSubmitParts: (conversationId: string) => UIMessagePart[];
}

export interface ClockSlice {
  clockOffset: number;
  setClockOffset: (serverTime: number) => void;
}

export type AppStoreState = SettingsSlice & ChatInputSlice & ClockSlice;
