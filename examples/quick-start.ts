import { createProvider, pairingErrorMessage, statusMessage } from "@tik-choco/mistlib-mcp";
import { fromMistseed } from "@tik-choco/mistlib-mcp/mistseed";
import * as node from "@tik-choco/mistseed/node";

const lang = "en";
const statusLabel = document.querySelector("#mcp-status")!;
const pairingError = document.querySelector("#mcp-pairing-error")!;

const provider = createProvider({ namespace: "tc-note", title: "Notes", transport: fromMistseed(node) });
statusLabel.textContent = statusMessage(provider.status, lang);
provider.onStatus((status) => { statusLabel.textContent = statusMessage(status, lang); });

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
