export const DEFAULT_DETAIL_WIDTH = 390;
export const MIN_DETAIL_WIDTH = 350;
export const MAX_DETAIL_WIDTH = 960;
export const MAX_DETAIL_RATIO = 0.6;
export const MIN_CANVAS_WIDTH = 360;

export interface ViewerLayout {
  readonly detailWidth?: number;
  readonly noDetail?: boolean;
  readonly noTimeline?: boolean;
}

export function maxDetailWidth(bodyWidth: number): number {
  if (!Number.isFinite(bodyWidth) || bodyWidth <= 0) return MAX_DETAIL_WIDTH;
  return Math.round(
    Math.max(
      MIN_DETAIL_WIDTH,
      Math.min(MAX_DETAIL_WIDTH, bodyWidth * MAX_DETAIL_RATIO, bodyWidth - MIN_CANVAS_WIDTH),
    ),
  );
}

/** Keeps the detail panel within bounds while always leaving room for the tree canvas. */
export function clampDetailWidth(width: number, bodyWidth: number): number {
  if (!Number.isFinite(width)) return DEFAULT_DETAIL_WIDTH;
  const max = maxDetailWidth(bodyWidth);
  return Math.round(Math.min(max, Math.max(MIN_DETAIL_WIDTH, width)));
}

export function parseViewerLayout(text: string | null | undefined): ViewerLayout {
  if (!text) return {};
  try {
    const raw = JSON.parse(text) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const record = raw as Record<string, unknown>;
    const detailWidth =
      typeof record.detailWidth === 'number' && Number.isFinite(record.detailWidth)
        ? clampDetailWidth(record.detailWidth, 0)
        : undefined;
    return {
      ...(detailWidth !== undefined ? { detailWidth } : {}),
      ...(record.noDetail === true ? { noDetail: true } : {}),
      ...(record.noTimeline === true ? { noTimeline: true } : {}),
    };
  } catch {
    return {};
  }
}
