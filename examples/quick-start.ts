import { createProvider, pairingErrorMessage, statusMessage, watchConnectionHint } from "@tik-choco/mistlib-mcp";
import { fromMistseed } from "@tik-choco/mistlib-mcp/mistseed";
import * as node from "@tik-choco/mistseed/node";

const lang = "en";
const statusLabel = document.querySelector("#mcp-status")!;
const connectionHint = document.querySelector("#mcp-connection-hint")!;
const pairingError = document.querySelector("#mcp-pairing-error")!;

const provider = createProvider({ namespace: "example-notes", title: "Notes", transport: fromMistseed(node) });
statusLabel.textContent = statusMessage(provider.status, lang);
const stopWatchingStatus = provider.onStatus((status) => { statusLabel.textContent = statusMessage(status, lang); });

const stopWatchingHint = watchConnectionHint(provider, {
  lang,
  onHint: (message) => { connectionHint.textContent = message; },
});

function disposePairingUI() {
  stopWatchingHint();
  stopWatchingStatus();
  connectionHint.textContent = "";
}

provider.registerTool("note.list", {
  inputSchema: { type: "object", additionalProperties: false },
  annotations: { readOnlyHint: true },
}, () => [{ title: "Shopping list" }]);

async function pairFromUI(code: string) {
  pairingError.textContent = "";
  try {
    await provider.pair(code);
  } catch (error) {
    pairingError.textContent = pairingErrorMessage(error, lang);
  }
}
