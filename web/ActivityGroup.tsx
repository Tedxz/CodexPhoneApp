import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { ConversationItem } from '../shared/protocol';
import { activityRows, activitySummary, type ActivityRow } from '../shared/activity-groups';
import {
  captureTimelineAnchor,
  restoreTimelineAnchor,
  type TimelineAnchor,
} from './timeline-anchor';

interface ActivityTimelineProps {
  items: ConversationItem[];
  renderItem: (item: ConversationItem) => ReactNode;
  onInspect: () => void;
  onLayout: () => void;
}

/** The parent keys this component by target and thread, resetting disclosure on navigation. */
export function ActivityTimeline({
  items,
  renderItem,
  onInspect,
  onLayout,
}: ActivityTimelineProps) {
  const committedRows = useRef<ActivityRow[]>([]);
  const rows = activityRows(items, committedRows.current);
  useLayoutEffect(() => {
    committedRows.current = rows;
  }, [rows]);
  const itemRow = (item: ConversationItem) => (
    <div key={`item:${item.id}`} className="timeline-item" data-timeline-anchor={`item:${item.id}`}>
      {renderItem(item)}
    </div>
  );
  return rows.map((row) =>
    row.kind === 'activity' ? (
      <ActivityGroup key={row.id} row={row} onInspect={onInspect} onLayout={onLayout}>
        {row.items.map(itemRow)}
      </ActivityGroup>
    ) : (
      itemRow(row.items[0])
    ),
  );
}

export function ActivityGroup({
  row,
  children,
  onInspect,
  onLayout,
}: {
  row: ActivityRow;
  children: ReactNode;
  onInspect: () => void;
  onLayout: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const details = useRef<HTMLDetailsElement>(null);
  const reading = useRef<{ container: HTMLElement; anchor: TimelineAnchor } | undefined>(undefined);
  useLayoutEffect(() => {
    const previous = reading.current;
    reading.current = undefined;
    if (previous) {
      restoreTimelineAnchor(previous.container, previous.anchor);
      onLayout();
    }
  }, [expanded, onLayout]);
  return (
    <details ref={details} className="activity-group" open={expanded}>
      <summary
        data-timeline-anchor={row.id}
        aria-expanded={expanded}
        onClick={(event) => {
          event.preventDefault();
          const container = details.current?.closest<HTMLElement>('.timeline');
          if (container) reading.current = { container, anchor: captureTimelineAnchor(container) };
          onInspect();
          setExpanded((value) => !value);
        }}
      >
        <svg
          className="activity-group-chevron"
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <polyline points="4,2 8,6 4,10" />
        </svg>
        <span className="activity-group-summary">{activitySummary(row.items)}</span>
        <span className="activity-group-action">{expanded ? '收起' : '展开'}</span>
      </summary>
      <div className="activity-group-content">{children}</div>
    </details>
  );
}
