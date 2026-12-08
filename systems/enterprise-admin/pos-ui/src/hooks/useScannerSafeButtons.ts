import { useCallback, useLayoutEffect, useRef, type KeyboardEvent, type RefObject } from 'react';
import { BARCODE_KEY_GAP_MS, BARCODE_MIN_CODE_LENGTH } from '../services/barcodeService';

// Keyboard-wedge scans and intentional button activations share the same keys.
export function useScannerSafeButtons(overlayRef: RefObject<HTMLDivElement | null>) {
  const burst = useRef({ hasInput: false, characters: 0, spaces: 0, lastKeyAt: 0 });
  const space = useRef<{ button: HTMLButtonElement; timer?: ReturnType<typeof setTimeout> } | null>(null);
  const resetBurst = useCallback(() => {
    burst.current = { hasInput: false, characters: 0, spaces: 0, lastKeyAt: 0 };
  }, []);
  const cancelSpace = useCallback(() => {
    clearTimeout(space.current?.timer);
    space.current = null;
  }, []);
  const abandonKeys = useCallback(() => {
    cancelSpace();
    resetBurst();
  }, [cancelSpace, resetBurst]);

  useLayoutEffect(() => {
    window.addEventListener('blur', abandonKeys);
    document.addEventListener('visibilitychange', abandonKeys);
    return () => {
      window.removeEventListener('blur', abandonKeys);
      document.removeEventListener('visibilitychange', abandonKeys);
      abandonKeys();
    };
  }, [abandonKeys]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    cancelSpace(); // Any subsequent key disambiguates/cancels the standalone Space.
    if (event.timeStamp - burst.current.lastKeyAt > BARCODE_KEY_GAP_MS) resetBurst();
    const scan = burst.current;
    const key = event.key;
    if (key === 'Enter') {
      if (scan.characters >= BARCODE_MIN_CODE_LENGTH || event.repeat || event.nativeEvent.isComposing) event.preventDefault();
      resetBurst();
    } else if (key === 'Tab' || key === 'Escape') {
      resetBurst();
    } else {
      if (key === ' ') {
        const button = event.target;
        if (!event.defaultPrevented && event.nativeEvent.isTrusted && !event.nativeEvent.isComposing
          && !event.repeat && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey
          && !scan.hasInput && button instanceof HTMLButtonElement && !button.disabled
          && document.activeElement === button) space.current = { button };
        // Space can be the first character of a scan; suppress native button
        // activation until an uninterrupted release and quiet window prove intent.
        event.preventDefault();
      }
      // Same key-length and gap rules as barcodeService: modifiers by themselves
      // don't break the burst. Keep bounded trimmed length, never the actual code.
      if (key.length === 1 && !event.nativeEvent.isComposing) {
        scan.hasInput = true;
        if (key.trim().length === 0) {
          if (scan.characters > 0) scan.spaces = Math.min(scan.spaces + 1, BARCODE_MIN_CODE_LENGTH);
        } else {
          scan.characters = Math.min(scan.characters + scan.spaces + 1, BARCODE_MIN_CODE_LENGTH);
          scan.spaces = 0;
        }
      }
      scan.lastKeyAt = event.timeStamp;
    }
  }

  function onKeyUp(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== ' ') return;
    const handled = event.defaultPrevented;
    event.preventDefault();
    event.stopPropagation();
    const pending = space.current;
    if (!pending || pending.timer !== undefined) return;
    if (handled || !event.nativeEvent.isTrusted || event.nativeEvent.isComposing || event.target !== pending.button) {
      cancelSpace();
      return;
    }
    pending.timer = setTimeout(() => {
      const button = pending.button;
      if (space.current !== pending) return;
      abandonKeys();
      if (document.visibilityState === 'visible' && document.hasFocus() && document.activeElement === button
        && !button.disabled && overlayRef.current?.contains(button)) button.click();
    }, BARCODE_KEY_GAP_MS + 1);
  }

  return { abandonKeys, onKeyDown, onKeyUp };
}
