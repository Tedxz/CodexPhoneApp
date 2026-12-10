import { useEffect, type RefObject } from 'react';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

/** Scoped modal focus trap with Escape dismissal and focus restoration. */
export function useDialogFocusTrap(
  containerRef: RefObject<HTMLElement | null>,
  open: boolean,
  onClose: () => void,
  canClose = true,
  options?: {
    returnFocusRef?: RefObject<HTMLElement | null>;
    shouldRestoreFocus?: () => boolean;
  },
): void {
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    const frame = requestAnimationFrame(() => {
      const root = containerRef.current;
      root?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)?.focus();
    });
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && canClose) {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const root = containerRef.current;
      if (!root) return;
      const controls = [...root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)];
      const first = controls[0];
      const last = controls.at(-1);
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', keydown);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('keydown', keydown);
      if (options?.shouldRestoreFocus && !options.shouldRestoreFocus()) return;
      const target = options?.returnFocusRef?.current ?? previous;
      target?.focus({ preventScroll: true });
    };
  }, [containerRef, open, onClose, canClose]);
}
