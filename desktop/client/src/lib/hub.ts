// OpenLex hub events — the offline link from the engine to the desktop App.
// The Electron preload exposes window.lexvault.hub (main/hub-client.js);
// in a plain browser build it doesn't exist and everything here is a no-op.
// The Word pane is not shipped (F-25), so the app offers no "send to Word"
// affordance; this still receives events (matter/policy changes, a
// developer pane's "continue in the app") if a pane is ever connected.
export interface HubEvent {
  id?: string
  type: 'insert-text' | 'open-in-app' | 'provider-changed' | 'policy-changed' | 'matter-changed' | 'hello'
  from?: string
  data?: { text?: string; view?: string; query?: string; docId?: string | null; matterId?: string | null }
}

interface HubBridge {
  onEvent: (cb: (ev: HubEvent) => void) => void
}

export function hubBridge(): HubBridge | null {
  if (typeof window === 'undefined') return null
  return ((window as any).lexvault?.hub as HubBridge) || null
}
