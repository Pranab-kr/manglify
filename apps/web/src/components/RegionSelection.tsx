"use client";

import type { Box } from "@manglify/shared/contracts";
import { type PointerEvent, useRef, useState } from "react";

const corners = { nw: "top left", ne: "top right", sw: "bottom left", se: "bottom right" };
type Handle = keyof typeof corners | "move";
type Drag = { id: number; x: number; y: number; box: Box | null; handle: Handle };
const clamp = (n: number, min = 0, max = 1) => Math.max(min, Math.min(n, max));

function adjust(box: Box, handle: Handle, dx: number, dy: number, minW: number, minH: number): Box {
  if (handle === "move")
    return {
      ...box,
      x: clamp(box.x + dx, 0, 1 - box.width),
      y: clamp(box.y + dy, 0, 1 - box.height),
    };
  const right = box.x + box.width;
  const bottom = box.y + box.height;
  const x = handle.includes("w") ? clamp(box.x + dx, 0, right - minW) : box.x;
  const y = handle.includes("n") ? clamp(box.y + dy, 0, bottom - minH) : box.y;
  return {
    x,
    y,
    width: (handle.includes("e") ? clamp(right + dx, x + minW, 1) : right) - x,
    height: (handle.includes("s") ? clamp(bottom + dy, y + minH, 1) : bottom) - y,
  };
}

export function RegionSelection({
  box,
  rect,
  pageIndex,
  onChange,
  disabled,
}: {
  box: Box | null;
  rect: Box;
  pageIndex: number;
  onChange: (box: Box) => void;
  disabled: boolean;
}) {
  const drag = useRef<Drag | null>(null);
  const [preview, setPreview] = useState<Box | null>(null);
  const shown = preview ?? box;
  const minW = Math.min(1, 24 / rect.width);
  const minH = Math.min(1, 24 / rect.height);
  const point = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: clamp((e.clientX - r.left) / r.width), y: clamp((e.clientY - r.top) / r.height) };
  };
  const update = (e: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start || start.id !== e.pointerId) return null;
    const { x, y } = point(e);
    const dx = x - start.x;
    const dy = y - start.y;
    if (start.box) return adjust(start.box, start.handle, dx, dy, minW, minH);
    return {
      x: Math.min(start.x, x),
      y: Math.min(start.y, y),
      width: Math.abs(dx),
      height: Math.abs(dy),
    };
  };
  const cancel = () => {
    drag.current = null;
    setPreview(null);
  };
  return (
    <div
      className="selection-layer"
      data-drawing={!box}
      style={{
        left: rect.x,
        top: rect.y,
        width: rect.width,
        height: rect.height,
      }}
      onPointerDown={(e) => {
        if (disabled || !e.isPrimary || e.button !== 0) return;
        const handle = (e.target as HTMLElement).dataset.handle as Handle | undefined;
        if (box && !handle) return;
        drag.current = { id: e.pointerId, ...point(e), box, handle: handle ?? "move" };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (drag.current) setPreview(update(e));
      }}
      onPointerUp={(e) => {
        const next = update(e);
        if (!next) return;
        cancel();
        if (next.width + 1e-8 >= minW && next.height + 1e-8 >= minH) onChange(next);
      }}
      onLostPointerCapture={cancel}
      onPointerCancel={cancel}
    >
      {shown && (
        <div
          className="selection-frame"
          style={{
            left: shown.x * rect.width,
            top: shown.y * rect.height,
            width: shown.width * rect.width,
            height: shown.height * rect.height,
          }}
        >
          <button
            type="button"
            className="selection-move"
            data-testid={`crop-box-${pageIndex}`}
            data-handle="move"
            disabled={disabled}
            aria-label="Move selection"
            title="Arrow keys move the area. Shift and arrow keys resize it."
            onKeyDown={(e) => {
              if (!box || !e.key.startsWith("Arrow")) return;
              e.preventDefault();
              const dx = Number(e.key === "ArrowRight") - Number(e.key === "ArrowLeft");
              const dy = Number(e.key === "ArrowDown") - Number(e.key === "ArrowUp");
              onChange(
                adjust(
                  box,
                  e.shiftKey ? "se" : "move",
                  (dx * 4) / rect.width,
                  (dy * 4) / rect.height,
                  minW,
                  minH,
                ),
              );
            }}
          />
          {Object.entries(corners).map(([key, label]) => (
            <button
              key={key}
              type="button"
              data-handle={key}
              className="selection-handle"
              tabIndex={-1}
              aria-label={`Resize ${label}`}
              disabled={disabled}
            />
          ))}
        </div>
      )}
    </div>
  );
}
