import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { isImeKey } from './keyboard';

function show(dialog: HTMLDialogElement | null) {
  if (!dialog) return;
  dialog.showModal();
  return () => dialog.close();
}

export function Dialog({
  title,
  busy,
  dismiss,
  editor,
  children,
}: {
  title: string;
  busy: boolean;
  dismiss: () => void;
  editor?: boolean;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // A snapshot or draft reset can remove or disable the focused control.
    const active = document.activeElement;
    if (
      !busy &&
      (active === document.body ||
        (panel.current?.contains(active) && active?.matches(':disabled')))
    )
      panel.current?.focus({ preventScroll: true });
  });
  return (
    <dialog
      ref={show}
      aria-label={title}
      className="modal-backdrop"
      onCancel={(event) => event.preventDefault()}
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) dismiss();
      }}
    >
      <div
        ref={panel}
        tabIndex={-1}
        className={editor ? 'modal wide' : 'modal'}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !isImeKey(event.nativeEvent) && !busy) {
            event.preventDefault();
            dismiss();
          }
          if (event.key !== 'Tab') return;
          const stops = Array.from(
            event.currentTarget.querySelectorAll<HTMLElement>(
              'button, input, textarea, select, summary, a[href], [tabindex]',
            ),
          ).filter(
            (element) =>
              element.tabIndex >= 0 &&
              !element.matches(':disabled') &&
              element.getClientRects().length,
          );
          const index = stops.findIndex((element) => element === document.activeElement);
          if (index === -1 || index === (event.shiftKey ? 0 : stops.length - 1)) {
            event.preventDefault();
            (event.shiftKey ? stops.at(-1) : stops[0])?.focus();
          }
        }}
      >
        <div className="section-top">
          <h2>{title}</h2>
          {!editor && <button onClick={dismiss}>关闭</button>}
        </div>
        {children}
      </div>
    </dialog>
  );
}
