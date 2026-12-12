import { AudioPlayer, type AudioPlayerStatus } from "app-t4uikit";

export type { AudioPlayerStatus };

export function createAudioPlayer(): AudioPlayer {
  return new AudioPlayer();
}
