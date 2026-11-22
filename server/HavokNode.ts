/**
 * Havok for Node processes (game server, bots, headless tools): the same
 * WebAssembly build the browser loads, read from the installed package.
 * One instance per process, made on first use.
 */

import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import type { HavokPhysicsWithBindings } from "@babylonjs/havok";
import type { CollisionWorld } from "../../../shared/collision/CollisionWorld";
import { ItemSolids } from "../shared/items/ItemPhysics";

let loading: Promise<HavokPhysicsWithBindings> | null = null;

export function loadNodeHavok(): Promise<HavokPhysicsWithBindings> {
  loading ??= (async () => {
    try {
      const require = createRequire(import.meta.url);
      const file = await readFile(require.resolve("@babylonjs/havok/lib/esm/HavokPhysics.wasm"));
      const wasmBinary = new Uint8Array(file).buffer;
      const HavokPhysics = (await import("@babylonjs/havok")).default;
      return await HavokPhysics({ wasmBinary });
    } catch (error) {
      // A later call tries again
      loading = null;
      throw error;
    }
  })();
  return loading;
}

/** The map's solids for Havok item physics, or null (logged) when Havok cannot load here. */
export async function createItemSolids(collision: CollisionWorld): Promise<ItemSolids | null> {
  const geometry = collision.solidGeometry?.();
  if (!geometry) return null;
  try {
    const solids = new ItemSolids(await loadNodeHavok(), geometry);
    console.log(`[Map] Item physics: ${solids.solidCount} solids`);
    return solids;
  } catch (error) {
    console.warn("[Map] Item physics unavailable, weapons are thrown as points:", error);
    return null;
  }
}
