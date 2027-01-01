declare global {
  /** Connection state shown in the editor header and exposed through the debug hook. */
  type ConnectionStatus =
    | 'connected'
    | 'connecting'
    | 'disconnected'
    | 'offline'
    | 'unauthorized'
    | 'forbidden';

  /** E2E debug hooks attached to window while a document editor is mounted. */
  interface CollabDebugHook {
    getDocId(): string;
    getText(): string;
    getStateDigest(): Promise<string>;
    getStatus(): ConnectionStatus;
    setOffline(offline: boolean): void;
    isOffline(): boolean;
    getAwarenessCount(): number;
  }

  interface Window {
    __collab?: CollabDebugHook;
  }
}

export {};
