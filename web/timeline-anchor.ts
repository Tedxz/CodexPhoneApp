export interface TimelineAnchor {
  key?: string;
  offset: number;
  scrollTop: number;
  scrollHeight: number;
}

/** Record the first visible message or activity summary, rather than a page index. */
export function captureTimelineAnchor(container: HTMLElement): TimelineAnchor {
  const viewport = container.getBoundingClientRect();
  const anchor: TimelineAnchor = {
    offset: 0,
    scrollTop: container.scrollTop,
    scrollHeight: container.scrollHeight,
  };
  for (const element of container.querySelectorAll<HTMLElement>('[data-timeline-anchor]')) {
    const bounds = element.getBoundingClientRect();
    if (bounds.height > 0 && bounds.bottom > viewport.top && bounds.top < viewport.bottom) {
      anchor.key = element.dataset.timelineAnchor;
      anchor.offset = bounds.top - viewport.top;
      break;
    }
  }
  return anchor;
}

export function restoreTimelineAnchor(container: HTMLElement, anchor: TimelineAnchor): void {
  let offset = anchor.offset;
  let element = [...container.querySelectorAll<HTMLElement>('[data-timeline-anchor]')].find(
    (candidate) => candidate.dataset.timelineAnchor === anchor.key,
  );
  // A live activity can become part of a newly collapsed group when dialogue arrives.
  if (element && !element.getBoundingClientRect().height) {
    element =
      element.closest('.activity-group')?.querySelector<HTMLElement>(':scope > summary') ||
      undefined;
    offset = Math.max(0, offset);
  }
  if (element?.getBoundingClientRect().height) {
    container.scrollTop +=
      element.getBoundingClientRect().top - container.getBoundingClientRect().top - offset;
  } else {
    container.scrollTop = anchor.scrollTop + container.scrollHeight - anchor.scrollHeight;
  }
}
