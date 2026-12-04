/**
 * The game's logo over a blurred picture at a highlight reel's two ends. The
 * demo viewer shows it over the game, and the video export draws it onto each
 * movie frame; both take the logo's movement and the blur's strength from here,
 * so the two look the same.
 *
 * The logo is media and may not be installed: without it the ends are the
 * blurred picture alone.
 */

import { resolvePublicUrl } from "../../../engine/core/PublicUrls";
import type { ReelBrand } from "./CinematicDemoPlayer";

export const REEL_LOGO_URL = "/data/washoi.png";

/** The blur at its strongest, for a 1080-line picture; it scales with the picture's height. */
export const REEL_BLUR_PX = 26;
/** The logo's width as a share of the picture's, and its most as a share of the height. */
const LOGO_WIDTH = 0.6;
const LOGO_MAX_HEIGHT = 0.56;
/** How far a game sound is muffled at most: the low-pass cutoff, in hertz. */
export const MUFFLED_HZ = 380;
const OPEN_HZ = 20000;

/** The low-pass cutoff for a muffle of 0 (open) – 1 (muffled), even to the ear. */
export function muffleCutoffHz(muffle: number): number {
  const m = Math.max(0, Math.min(1, muffle));
  return OPEN_HZ * (MUFFLED_HZ / OPEN_HZ) ** m;
}

/** How the logo sits now: it grows in as it fades in, breathes, and leans and bends a little. */
export interface ReelLogoPose {
  opacity: number;
  scale: number;
  rotateDeg: number;
  skewDeg: number;
}

export function reelLogoPose(brand: ReelBrand): ReelLogoPose {
  const t = brand.ageMs / 1000;
  return {
    opacity: brand.logo,
    scale: (0.86 + 0.14 * brand.logo) * (1 + 0.03 * Math.sin(t * 2.4)),
    rotateDeg: -3 + 1.8 * Math.sin(t * 1.5),
    skewDeg: 3 * Math.sin(t * 1.9 + 1),
  };
}

/** The logo's drawn size in a picture `width` x `height`, for an image of `aspect` (width / height). */
export function reelLogoSize(width: number, height: number, aspect: number): { width: number; height: number } {
  const w = Math.min(width * LOGO_WIDTH, height * LOGO_MAX_HEIGHT * aspect);
  return { width: w, height: w / aspect };
}

/** Draw the picture, blurred as far as `brand` has it; the edges are overdrawn so the blur keeps them full. */
export function drawReelPicture(
  context: CanvasRenderingContext2D,
  picture: CanvasImageSource,
  brand: ReelBrand | null,
  width: number,
  height: number,
): void {
  const blur = brand ? REEL_BLUR_PX * (height / 1080) * brand.blur : 0;
  if (blur < 0.05) {
    context.drawImage(picture, 0, 0, width, height);
    return;
  }
  const margin = blur * 2;
  context.save();
  context.filter = `blur(${blur}px)`;
  context.drawImage(picture, -margin, -margin, width + margin * 2, height + margin * 2);
  context.restore();
}

/** Draw the logo over the middle of the picture as `brand` has it. */
export function drawReelLogo(
  context: CanvasRenderingContext2D,
  logo: HTMLImageElement | null,
  brand: ReelBrand | null,
  width: number,
  height: number,
): void {
  if (!brand || !logo?.naturalWidth || brand.logo <= 0) return;
  const pose = reelLogoPose(brand);
  const size = reelLogoSize(width, height, logo.naturalWidth / logo.naturalHeight);
  context.save();
  context.globalAlpha = pose.opacity;
  context.translate(width / 2, height / 2);
  context.rotate((pose.rotateDeg * Math.PI) / 180);
  context.transform(1, 0, Math.tan((pose.skewDeg * Math.PI) / 180), 1, 0, 0);
  context.scale(pose.scale, pose.scale);
  context.shadowColor = "rgba(0, 0, 0, 0.55)";
  context.shadowBlur = 30 * (height / 1080);
  context.drawImage(logo, -size.width / 2, -size.height / 2, size.width, size.height);
  context.restore();
}

/** The logo, loaded; null when it is not installed. */
export async function loadReelLogo(): Promise<HTMLImageElement | null> {
  const image = new Image();
  image.src = resolvePublicUrl(REEL_LOGO_URL);
  try {
    await image.decode();
    return image;
  } catch {
    return null;
  }
}
