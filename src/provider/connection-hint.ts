import type { Provider, ProviderStatus } from "./types.js";

const connectionHints = {
  en: "Still connecting. Check that mistl is open and both devices are online, then keep waiting.",
  ja: "接続に時間がかかっています。mistl が開いていて、両方の端末がオンラインであることを確認し、そのままお待ちください。",
  zh: "仍在连接。请确认 mistl 已打开且两台设备均已联网，然后继续等待。",
};

/** Show a localized recovery hint after continuous connecting. An empty string clears it. */
export function watchConnectionHint(
  provider: Pick<Provider, "status" | "onStatus">,
  { delayMs = 30_000, lang = "en", onHint }: {
    delayMs?: number;
    lang?: string;
    onHint: (message: string) => void;
  },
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
        onHint(connectionHints[lang === "ja" || lang === "zh" ? lang : "en"]);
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
