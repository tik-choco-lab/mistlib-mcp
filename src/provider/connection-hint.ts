import type { Provider, ProviderStatus } from "./types.js";

/** Show a recovery hint after continuous connecting. An empty string clears it. */
export function watchConnectionHint(
  provider: Pick<Provider, "status" | "onStatus">,
  { delayMs = 30_000, onHint }: { delayMs?: number; onHint: (message: string) => void },
): () => void {
  let lastState: ProviderStatus["state"] | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let hintVisible = false;
  let stopped = false;

  function update({ state }: ProviderStatus) {
    if (stopped || state === lastState) return;
    lastState = state;
    clearTimeout(timer);

    if (state === "connecting") {
      timer = setTimeout(() => {
        hintVisible = true;
        onHint("Still connecting. Check that mistl is open and both devices are online, then keep waiting.");
      }, delayMs);
    } else if (hintVisible) {
      hintVisible = false;
      onHint("");
    }
  }

  const unsubscribe = provider.onStatus(update);
  update(provider.status);

  return () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    unsubscribe();
  };
}
