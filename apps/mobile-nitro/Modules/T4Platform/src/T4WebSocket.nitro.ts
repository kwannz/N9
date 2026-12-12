import { Android, iOS, type HybridObject } from "nitro-core";

export * from "#nitro/T4WebSocket";

/** Native WebSocket supporting custom HTTP handshake headers (e.g. Authorization: Bearer). */
@iOS({ language: "swift", implementation: { className: "HybridT4WebSocket" } })
@Android({ language: "kotlin", implementation: { className: "HybridT4WebSocket" } })
export declare class T4WebSocket extends HybridObject {
  public constructor(url: string, headers: Record<string, string>);

  send(data: string | ArrayBuffer): Promise<void>;
  close(): void;
  setOnOpened(listener: (() => void) | undefined): void;
  setOnMessage(listener: ((data: string | ArrayBuffer) => void) | undefined): void;
  setOnError(listener: ((message: string) => void) | undefined): void;
  setOnClosed(listener: (() => void) | undefined): void;
}
