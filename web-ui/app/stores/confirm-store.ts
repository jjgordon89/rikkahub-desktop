// 7-4: Promise-based global confirm dialog replacing native window.confirm.
// Usage: `if (!(await confirmDialog({ title: "Delete this item?" }))) return;`
// Rendered by <GlobalConfirmDialog/> in root.tsx; one active request at a time
// (a new request resolves any previous one as cancelled).

import { create } from "zustand";

export interface ConfirmOptions {
  title: string;
  description?: string;
  /** Confirm button label; defaults to common:confirm_dialog.confirm */
  confirmLabel?: string;
  /** Cancel button label; defaults to common:confirm_dialog.cancel. */
  cancelLabel?: string;
  /** Use destructive styling on confirm button for dangerous actions (delete/overwrite). */
  danger?: boolean;
}

interface ConfirmStoreState {
  pending: (ConfirmOptions & { resolve: (ok: boolean) => void }) | null;
  open: (req: ConfirmOptions & { resolve: (ok: boolean) => void }) => void;
  settle: (ok: boolean) => void;
}

export const useConfirmStore = create<ConfirmStoreState>((set, get) => ({
  pending: null,
  open: (req) => {
    get().pending?.resolve(false);
    set({ pending: req });
  },
  settle: (ok) => {
    const current = get().pending;
    if (!current) return;
    set({ pending: null });
    current.resolve(ok);
  },
}));

export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => useConfirmStore.getState().open({ ...options, resolve }));
}
