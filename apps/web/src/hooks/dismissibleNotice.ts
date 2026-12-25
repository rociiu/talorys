import { useState } from "react";

/** Keep each notice dismissed independently in this browser. */
export function useDismissibleNotice(storageKey: string) {
  const [visible, setVisible] = useState(() => {
    try {
      return localStorage.getItem(storageKey) !== "1";
    } catch {
      return true;
    }
  });

  function dismiss() {
    setVisible(false);
    try {
      localStorage.setItem(storageKey, "1");
    } catch {
      // Dismiss for this render even when the browser blocks storage.
    }
  }

  return { visible, dismiss };
}
