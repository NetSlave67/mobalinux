// A missing-tool error ends with this marker; it crosses IPC as text and the UI turns it
// into an Install button. Shared so the main process and the window read it the same way.
export const INSTALL_MARKER = /\s*\[install:([a-z0-9]+)\]$/;
