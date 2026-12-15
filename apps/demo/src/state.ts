import type { Box } from "@manglify/shared/contracts";
import type { PageRenderPlan, RenderPlanRegionInput } from "@manglify/shared/layout";
import type { PageJobResult, RegionEditState } from "@manglify/shared/pipeline";
import type { DecodedPageAsset } from "./canvas-helper.js";

export interface DemoPageState {
  asset: DecodedPageAsset;
  ocrKey?: string | undefined;
  jobResult?: PageJobResult | undefined;
  regions: RenderPlanRegionInput[];
  renderPlan?: PageRenderPlan | undefined;
  stageEl?: HTMLElement | undefined;
  overlayEl?: HTMLElement | undefined;
  imgEl?: HTMLImageElement | undefined;
  cropBoxEl?: HTMLElement | undefined;
}

export interface HistorySnapshot {
  edits: Map<string, RegionEditState>;
  explicitOrderByPage: Map<string, string[]>;
  regionsByPage: Map<string, RenderPlanRegionInput[]>;
}

export function cloneRegions(regions: readonly RenderPlanRegionInput[]): RenderPlanRegionInput[] {
  return regions.map((r) => ({ ...r }));
}

export function cloneEditsMap(
  edits: ReadonlyMap<string, RegionEditState>,
): Map<string, RegionEditState> {
  const copy = new Map<string, RegionEditState>();
  for (const [k, v] of edits.entries()) {
    copy.set(k, { ...v });
  }
  return copy;
}

export function cloneOrderMap(orders: ReadonlyMap<string, string[]>): Map<string, string[]> {
  const copy = new Map<string, string[]>();
  for (const [k, v] of orders.entries()) {
    copy.set(k, [...v]);
  }
  return copy;
}

export class UndoRedoHistory {
  private undoStack: HistorySnapshot[] = [];
  private redoStack: HistorySnapshot[] = [];

  push(snapshot: HistorySnapshot): void {
    this.undoStack.push(snapshot);
    this.redoStack = [];
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  undo(current: HistorySnapshot): HistorySnapshot | null {
    const prev = this.undoStack.pop();
    if (!prev) {
      return null;
    }
    this.redoStack.push(current);
    return prev;
  }

  redo(current: HistorySnapshot): HistorySnapshot | null {
    const next = this.redoStack.pop();
    if (!next) {
      return null;
    }
    this.undoStack.push(current);
    return next;
  }

  clear(): void {
    this.undoStack = [];
    this.redoStack = [];
  }
}

export interface CropSelectionState {
  enabled: boolean;
  pageIndex: number;
  bounds: Box | null;
}
