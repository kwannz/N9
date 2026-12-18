import { AudioPlayer, type AudioPlayerStatus } from "app-n9uikit";

export type { AudioPlayerStatus };

export function createAudioPlayer(): AudioPlayer {
  return new AudioPlayer();
}
