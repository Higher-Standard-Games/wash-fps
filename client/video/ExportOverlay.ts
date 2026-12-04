import type { CinematicDemoPlayer } from "../CinematicDemoPlayer";
import { drawReelEffects } from "../ReelEffects";
import { drawReelLogo, drawReelPicture } from "../ReelLogo";

/** The movie frame's picture, blurred at the reel's two ends as playback blurs it. */
export function drawReelFrame(
  context: CanvasRenderingContext2D,
  picture: CanvasImageSource,
  player: CinematicDemoPlayer,
): void {
  const { width, height } = context.canvas;
  drawReelPicture(context, picture, player.getBrand(), width, height);
}

/** Reel graphics share their copy/data with playback; controls stay outside this surface. */
export function drawReelOverlay(
  context: CanvasRenderingContext2D,
  player: CinematicDemoPlayer,
  logo: HTMLImageElement | null,
): void {
  const { width, height } = context.canvas;
  // The comic effects and the scene's tag first, at the movie's own size, so the veil covers them as it covers the picture
  drawReelEffects(context, player.getEffects(), width, height);
  const veil = player.getVeil();
  if (veil.opacity > 0) {
    context.globalAlpha = veil.opacity;
    context.fillStyle = veil.color;
    context.fillRect(0, 0, width, height);
    context.globalAlpha = 1;
  }
  drawReelLogo(context, logo, player.getBrand(), width, height);
}
