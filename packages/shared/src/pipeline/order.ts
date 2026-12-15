import type { Box, ReadingDirection } from "../contracts/index.js";

export interface OrderableRegion {
  id: string;
  textBox: Box;
  panelId?: string | undefined;
  readingOrderOverride?: number | undefined;
}

export interface PanelBounds {
  id: string;
  box: Box;
}

export interface ReadingOrderOptions {
  readingDirection: ReadingDirection;
  directionOverride?: ReadingDirection | undefined;
  panels?: readonly PanelBounds[] | undefined;
  panelDirections?: Readonly<Record<string, ReadingDirection>> | undefined;
  explicitOrder?: readonly string[] | undefined;
}

export interface OrderedRegionEntry<T extends OrderableRegion = OrderableRegion> {
  region: T;
  orderIndex: number;
  resolvedPanelId?: string | undefined;
}

interface SpatialItem<T> {
  id: string;
  box: Box;
  payload: T;
}

const CUT_EPSILON = 1e-6;

function compareStringsDeterministic(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function boxArea(box: Box): number {
  return box.width * box.height;
}

function boxCenter(box: Box): { x: number; y: number } {
  return {
    x: box.x + box.width / 2,
    y: box.y + box.height / 2,
  };
}

function findEnclosingPanel(box: Box, panels: readonly PanelBounds[]): PanelBounds | undefined {
  if (panels.length === 0) {
    return undefined;
  }
  const center = boxCenter(box);
  let best: PanelBounds | undefined;
  let bestArea = Number.POSITIVE_INFINITY;

  for (const panel of panels) {
    const inside =
      center.x >= panel.box.x &&
      center.x <= panel.box.x + panel.box.width &&
      center.y >= panel.box.y &&
      center.y <= panel.box.y + panel.box.height;
    if (!inside) {
      continue;
    }
    const area = boxArea(panel.box);
    if (
      area < bestArea ||
      (area === bestArea &&
        best !== undefined &&
        compareStringsDeterministic(panel.id, best.id) < 0)
    ) {
      best = panel;
      bestArea = area;
    }
  }
  return best;
}

function splitByAxis<T>(
  items: readonly SpatialItem<T>[],
  axis: "x" | "y",
): Array<SpatialItem<T>[]> | null {
  if (items.length <= 1) {
    return null;
  }

  const sorted = [...items].sort((a, b) => {
    const aStart = axis === "x" ? a.box.x : a.box.y;
    const bStart = axis === "x" ? b.box.x : b.box.y;
    if (aStart !== bStart) {
      return aStart - bStart;
    }
    const aEnd = aStart + (axis === "x" ? a.box.width : a.box.height);
    const bEnd = bStart + (axis === "x" ? b.box.width : b.box.height);
    if (aEnd !== bEnd) {
      return aEnd - bEnd;
    }
    return compareStringsDeterministic(a.id, b.id);
  });

  const groups: Array<SpatialItem<T>[]> = [];
  let currentGroup: SpatialItem<T>[] = [];
  let currentMaxEnd = Number.NEGATIVE_INFINITY;

  for (const item of sorted) {
    const start = axis === "x" ? item.box.x : item.box.y;
    const end = start + (axis === "x" ? item.box.width : item.box.height);

    if (currentGroup.length === 0) {
      currentGroup = [item];
      currentMaxEnd = end;
      continue;
    }

    if (start >= currentMaxEnd - CUT_EPSILON) {
      groups.push(currentGroup);
      currentGroup = [item];
      currentMaxEnd = end;
    } else {
      currentGroup.push(item);
      if (end > currentMaxEnd) {
        currentMaxEnd = end;
      }
    }
  }

  if (currentGroup.length > 0) {
    groups.push(currentGroup);
  }

  return groups.length > 1 ? groups : null;
}

function fallbackSortSpatial<T>(
  items: readonly SpatialItem<T>[],
  direction: ReadingDirection,
): SpatialItem<T>[] {
  return [...items].sort((a, b) => {
    if (direction === "vertical-strip") {
      return a.box.y - b.box.y || a.box.x - b.box.x || compareStringsDeterministic(a.id, b.id);
    }

    const ca = boxCenter(a.box);
    const cb = boxCenter(b.box);
    const bandA = Math.floor(ca.y * 6);
    const bandB = Math.floor(cb.y * 6);
    if (bandA !== bandB) {
      return bandA - bandB;
    }

    if (direction === "rtl") {
      if (cb.x !== ca.x) {
        return cb.x - ca.x;
      }
      return a.box.y - b.box.y || b.box.x - a.box.x || compareStringsDeterministic(a.id, b.id);
    }

    if (ca.x !== cb.x) {
      return ca.x - cb.x;
    }
    return a.box.y - b.box.y || a.box.x - b.box.x || compareStringsDeterministic(a.id, b.id);
  });
}

function xyCutSort<T>(
  items: readonly SpatialItem<T>[],
  direction: ReadingDirection,
): SpatialItem<T>[] {
  if (items.length <= 1) {
    return [...items];
  }

  if (direction === "vertical-strip") {
    return fallbackSortSpatial(items, direction);
  }

  // Prefer horizontal gutter cuts first (top-to-bottom tiers), then vertical column cuts
  const horizontalGroups = splitByAxis(items, "y");
  if (horizontalGroups) {
    return horizontalGroups.flatMap((group) => xyCutSort(group, direction));
  }

  const verticalGroups = splitByAxis(items, "x");
  if (verticalGroups) {
    const orderedColumns = direction === "rtl" ? [...verticalGroups].reverse() : verticalGroups;
    return orderedColumns.flatMap((group) => xyCutSort(group, direction));
  }

  return fallbackSortSpatial(items, direction);
}

export function sortRegionsInReadingOrder<T extends OrderableRegion>(
  regions: readonly T[],
  options: ReadingOrderOptions,
): OrderedRegionEntry<T>[] {
  if (regions.length === 0) {
    return [];
  }

  const effectiveDirection = options.directionOverride ?? options.readingDirection;
  const panels = options.panels ?? [];
  const panelById = new Map<string, PanelBounds>(panels.map((p) => [p.id, p]));

  type Bucket = {
    bucketId: string;
    panelId?: string | undefined;
    box: Box;
    regions: T[];
  };

  const bucketsByKey = new Map<string, Bucket>();
  const resolvedPanelByRegionId = new Map<string, string | undefined>();

  for (const region of regions) {
    const explicitPanel = region.panelId ? panelById.get(region.panelId) : undefined;
    const matchedPanel = explicitPanel ?? findEnclosingPanel(region.textBox, panels);
    const resolvedPanelId = matchedPanel?.id ?? region.panelId;
    resolvedPanelByRegionId.set(region.id, resolvedPanelId);

    const bucketKey = matchedPanel ? `panel:${matchedPanel.id}` : `region:${region.id}`;
    const existing = bucketsByKey.get(bucketKey);
    if (existing) {
      existing.regions.push(region);
    } else {
      bucketsByKey.set(bucketKey, {
        bucketId: bucketKey,
        panelId: resolvedPanelId,
        box: matchedPanel ? matchedPanel.box : region.textBox,
        regions: [region],
      });
    }
  }

  const orderedBuckets = xyCutSort(
    [...bucketsByKey.values()].map((bucket) => ({
      id: bucket.bucketId,
      box: bucket.box,
      payload: bucket,
    })),
    effectiveDirection,
  );

  const spatiallyOrderedRegions: T[] = [];
  for (const bucketItem of orderedBuckets) {
    const bucket = bucketItem.payload;
    const panelDirection =
      (bucket.panelId ? options.panelDirections?.[bucket.panelId] : undefined) ??
      effectiveDirection;
    const orderedInsideBucket = xyCutSort(
      bucket.regions.map((reg) => ({
        id: reg.id,
        box: reg.textBox,
        payload: reg,
      })),
      panelDirection,
    );
    for (const item of orderedInsideBucket) {
      spatiallyOrderedRegions.push(item.payload);
    }
  }

  const spatialRankById = new Map<string, number>();
  for (let i = 0; i < spatiallyOrderedRegions.length; i += 1) {
    const reg = spatiallyOrderedRegions[i];
    if (reg) {
      spatialRankById.set(reg.id, i);
    }
  }

  const explicitIndexById = new Map<string, number>();
  if (options.explicitOrder) {
    for (let i = 0; i < options.explicitOrder.length; i += 1) {
      const id = options.explicitOrder[i];
      if (id !== undefined && !explicitIndexById.has(id)) {
        explicitIndexById.set(id, i);
      }
    }
  }

  const finalOrdered = [...spatiallyOrderedRegions].sort((a, b) => {
    const expA = explicitIndexById.get(a.id);
    const expB = explicitIndexById.get(b.id);
    if (expA !== undefined || expB !== undefined) {
      if (expA !== undefined && expB !== undefined) {
        return expA - expB;
      }
      return expA !== undefined ? -1 : 1;
    }

    const ovA = a.readingOrderOverride;
    const ovB = b.readingOrderOverride;
    if (ovA !== undefined || ovB !== undefined) {
      if (ovA !== undefined && ovB !== undefined && ovA !== ovB) {
        return ovA - ovB;
      }
      if (ovA !== undefined && ovB === undefined) {
        return -1;
      }
      if (ovA === undefined && ovB !== undefined) {
        return 1;
      }
    }

    return (
      (spatialRankById.get(a.id) ?? 0) - (spatialRankById.get(b.id) ?? 0) ||
      compareStringsDeterministic(a.id, b.id)
    );
  });

  return finalOrdered.map((region, orderIndex) => {
    const resolvedPanelId = resolvedPanelByRegionId.get(region.id);
    return {
      region,
      orderIndex,
      ...(resolvedPanelId !== undefined ? { resolvedPanelId } : {}),
    };
  });
}
