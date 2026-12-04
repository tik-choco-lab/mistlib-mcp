[English](README.md) | [日本語](README.ja.md) | [简体中文](README.zh.md)

# @tik-choco/mistlib-mcp

这是一个独立于传输层的 TypeScript/ESM SDK，供浏览器应用将自身功能作为 MCP 工具发布给 mistl。
此软件包不依赖 mistlib，也不会创建网络节点。

如果 tc-books 支持与 mistl 集成，你就可以对 mistl 说：“在 tc-books 里找一下《小王子》。”tc-books 会搜索自己的藏书，mistl 会向你显示结果。

## 用法

使用应用中已配置的 mistseed 共享节点。

### 将应用与 mistl 配对

从 mistl 获取一次性配对码，并填入应用的配对表单。连接成功后，mistl 就能使用应用发布的工具。

要离线体验配对，请按下文的步骤打开[配对示例](examples/pairing.html)，然后选择 **体验成功配对**。无需真实配对码。

### 快速开始

下面的最小示例会创建提供程序、显示连接状态、发布一个只读工具，并通过表单进行配对和错误提示。用户提交配对码时调用 `pairFromUI(code)`。

在配对界面中添加一个空的 `<p id="mcp-connection-hint" role="status"></p>`。连接持续 30 秒时，提示用户确认 mistl 已打开且两台设备均已联网。连接状态改变后，提示会消失。移除配对界面时，请调用 `disposePairingUI()`。

```ts
import { createProvider, pairingErrorMessage, statusMessage, watchConnectionHint } from "@tik-choco/mistlib-mcp";
import { fromMistseed } from "@tik-choco/mistlib-mcp/mistseed";
import * as node from "@tik-choco/mistseed/node";

const lang = "zh";
const statusLabel = document.querySelector("#mcp-status")!;
const connectionHint = document.querySelector("#mcp-connection-hint")!;
const pairingError = document.querySelector("#mcp-pairing-error")!;

const provider = createProvider({ namespace: "tc-note", title: "Notes", transport: fromMistseed(node) });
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
```

#### 确认笔记重命名

设置提供程序的 `confirm` 回调，在执行写入前显示操作摘要。此示例会显示示例笔记的 ID（`shopping`）和拟改用的标题，供用户在批准前核对。

```ts
import { createProvider } from "@tik-choco/mistlib-mcp";
import { confirmSummary } from "@tik-choco/mistlib-mcp/mcp";
import { fromMistseed } from "@tik-choco/mistlib-mcp/mistseed";
import * as node from "@tik-choco/mistseed/node";

const lang = "zh";
const note = { id: "shopping", title: "Shopping list" };

const provider = createProvider({
  namespace: "tc-note",
  title: "Notes",
  transport: fromMistseed(node),
  confirm: (request) => !request.signal.aborted && window.confirm(confirmSummary(request, lang).text),
});

provider.registerTool("note.rename", {
  title: "重命名笔记",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string" }, title: { type: "string" } },
    required: ["id", "title"],
    additionalProperties: false,
  },
  annotations: { destructiveHint: false },
}, ({ id, title }, { signal }) => {
  signal.throwIfAborted();
  if (id !== note.id || typeof title !== "string") throw new Error("Invalid note or title");
  note.title = title;
  return note;
});
```

### 首次配对与恢复

1. 用户启用 MCP 工具发布时，创建提供程序。通过 `provider.status` 获取初始状态，并用 `provider.onStatus` 订阅状态变化。如果状态为 `unpaired`，提示用户从 mistl 获取一次性配对码，并填入应用的配对表单。提交时调用 `provider.pair(code)`。
2. 状态为 `connecting` 时显示“正在连接…”。`pair(code)` 成功返回表示配对信息已保存。等到状态变为 `connected` 后，再显示“已连接到 mistl”。
3. 即使状态仍为 `unpaired`，也要捕获 `pair(code)` 的拒绝。保持表单可用。
4. 如果已有保存的配对信息，创建提供程序时会自动开始重新连接。沿用相同的状态显示方式。如果保存的配对已失效，或用户想切换网关，请等待 `provider.unpair()` 完成，再重复首次配对流程。

使用 `pairingErrorMessage(error, lang)` 可以用英语（`en`）、日语（`ja`）或中文（`zh`）显示下表中的消息。不支持的语言默认使用英语。配对码过期或不匹配也可能表现为超时。

| 错误代码或故障类型 | 消息 | 恢复步骤 |
| --- | --- | --- |
| `INVALID_PAIRING_CODE`（格式无效） | 请检查输入的配对码后重试。 | 核对 mistl 显示的配对码，然后重新输入。格式会在发出网络请求前在本地检查。 |
| `EXPIRED`（报告已过期） | 配对失败。请从 mistl 获取新的配对码后重试。 | 从 mistl 获取新的配对码并尽快提交。 |
| `AUTH_FAILED`（身份验证不匹配） | 配对失败。请从 mistl 获取新的配对码后重试。 | 从要连接的 mistl 网关获取新的配对码，并在应用中输入。 |
| 传输失败或超时（错误代码视情况而定） | 配对失败。请从 mistl 获取新的配对码后重试。 | 检查网络连接并确认可以访问 mistl，然后使用新的配对码重试。 |

完整的只读工具示例请参见[图书搜索示例](examples/books-tool/books-tool.ts)。它基于内存中的一小份藏书列表注册 `search_books`，并用 `toolResult` 返回《小王子》等搜索结果。其测试通过 `tools/list` 和 `tools/call` 调用该工具。

从 SDK 导入 `statusMessage` 即可显示连接状态标签。初次显示时使用 `statusMessage(provider.status, lang)`，更新时传入 `provider.onStatus` 回调收到的状态。支持英语（`en`）、日语（`ja`）和中文（`zh`），不支持的语言默认显示英语。

要运行[配对示例](examples/pairing.html)，请运行 `npm run build` 构建 SDK，在检出目录运行 `python3 -m http.server --bind 127.0.0.1`，然后打开 `http://127.0.0.1:8000/examples/pairing.html`。
页面会以浏览器语言（英语、日语或中文，其他语言回退为英语）打开，并记住你在页面上选择的语言。也可在本地 URL 末尾添加 `?lang=zh`。

如果 `connecting` 状态持续 30 秒，请显示提示，保留已保存的配对信息并继续等待。离开 `connecting` 状态时清除提示。此示例由应用分别提供显示连接提示和配对表单错误的回调。传入空字符串即可清除对应消息。移除界面时调用 `stopWatching()`。

```js
import { pairingErrorMessage } from "@tik-choco/mistlib-mcp";

function setupPairingUI(provider, showConnectionHint, showPairingError) {
  let lastState;
  let timer;
  function update({ state }) {
    if (state === lastState) return;
    lastState = state;
    clearTimeout(timer);
    showConnectionHint("");
    if (state === "connecting") {
      timer = setTimeout(() => {
        showConnectionHint("仍在连接。请确认 mistl 已打开且两台设备均在线，然后继续等待。");
      }, 30_000);
    }
  }

  const unsubscribe = provider.onStatus(update);
  update(provider.status);

  return {
    async pairFromUI(code) {
      showPairingError("");
      try {
        await provider.pair(code);
      } catch (error) {
        showPairingError(pairingErrorMessage(error, "zh"));
      }
    },
    stopWatching() {
      unsubscribe();
      clearTimeout(timer);
    },
  };
}
```

#### 首次只读检查

应用显示“已连接到 mistl”（`connected`）后，请对 mistl 说“列出我在 tc-note 里的笔记”。此请求会使用空参数（`{}`）调用只读工具 `note.list`。

如果应用中有笔记，mistl 应列出这些笔记。成功返回空列表（`[]`）表示已成功读取应用中的笔记，当前共有 0 条。如果 mistl 报错或请求超时，则检查失败。

```ts
import { createProvider } from "@tik-choco/mistlib-mcp";
import { fromMistseed } from "@tik-choco/mistlib-mcp/mistseed";
import * as node from "@tik-choco/mistseed/node";
import { listNotes, createNote } from "./notes.js";
const provider = createProvider({ namespace: "tc-note", title: "Notes",
  transport: fromMistseed(node),
  confirm: ({ name, arguments: args, signal }) => {
    if (signal.aborted || name !== "note.create" || typeof args.title !== "string") return false;
    return window.confirm(`要创建标题为 ${JSON.stringify(args.title)} 的笔记吗？`);
  },
});
provider.registerTool("note.list", { inputSchema: { type: "object", additionalProperties: false },
  annotations: { readOnlyHint: true } }, () => listNotes());
provider.registerTool("note.create", { inputSchema: { type: "object", properties: { title: { type: "string" } },
  required: ["title"], additionalProperties: false } }, (args, { signal }) => createNote(String(args.title), signal));
const pairFromUI = (code: string) => provider.pair(code);
const forgetFromUI = () => provider.unpair();
const stopPublishing = () => provider.dispose();
```

默认使用按源隔离的 `localStorage`，各命名空间共用同一份网关配对信息。
提供程序的默认 Ed25519 叶密钥是存储在 IndexedDB 中的不可导出 WebCrypto 私钥。
保存的配对信息包含 Noise 静态密钥材料，必须保密。同源脚本共享这一信任边界。
Web Locks 将每个命名空间的活动连接限制为一个。如果 Web Locks 不可用，各提供程序会独立运行，网关必须拒绝同一命名空间的重复活动连接。
`status` 和 `onStatus` 提供状态及网关 DID 密钥的 SHA-256 指纹。
`dispose()` 释放房间和锁，同时保留配对信息。`unpair()` 删除该源的配对信息并停止发布。
默认拒绝写入。工具处理函数仍须执行应用自身的授权检查、检查操作是否已取消，并在提交更改前重新验证状态。
有关网关握手和控制载荷的约定，请参阅[提供程序运行时 v1](spec/provider-runtime-v1.md)。

## 底层 MCP 服务器

```ts
import { McpServer, type McpTransport } from "@tik-choco/mistlib-mcp";

// Supply a directed, authenticated session transport for one peer.
declare const transport: McpTransport;
const server = new McpServer({
  namespace: "notes",
  transport,
  confirm: async ({ name, arguments: args, signal }) => {
    // Replace with a user-visible application confirmation; fail closed.
    return !signal.aborted && window.confirm(`${name}: ${JSON.stringify(args)}`);
  },
});

const unregister = server.registerTool("get", {
  title: "Get a note",
  description: "Fetch a note the current user can access.",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string" } },
    required: ["id"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
}, async (args, { signal }) => {
  signal.throwIfAborted();
  // Perform your application's own ACL checks and read the data here.
  return { id: args.id };
});

// On removal or session shutdown:
unregister();
server.dispose();
```

每个工具的风险级别由 `toolRisk(annotations)` 决定。`readOnlyHint: true` 表示读取，否则 `destructiveHint: false` 表示写入，其余情况（包括未提供提示）均视为破坏性操作。
注册写入或破坏性工具时，必须提供接收 `risk` 的 `confirm` 函数。非破坏性写入应显式设置 `destructiveHint: false`。
`tools/call` 必须在 `_meta["mistl/definitionDigest"]` 中携带列表所示工具定义的摘要（参见 `definitionDigest`）。如果工具定义后来发生了变化，服务器会拒绝执行。

如需向用户说明某次调用的作用，可将确认请求传给 `confirmSummary(request, lang)`。它返回工具名、风险级别、目标参数（如 `id` 或 `noteId`）、其余要发送的参数，以及可直接显示的 `text`（例如 `window.confirm(confirmSummary(request, lang).text)`）。过长的值会被截断。支持英语（`en`）、日语（`ja`）和中文（`zh`），不支持的语言默认显示英语。

每个 MCP 服务器实例仅用于一个已认证的对端会话。传输层传递完整 JSON-RPC 消息的 UTF-8 字节，而非明文网络数据包。
创建服务器前，请完成授权并建立安全信道。断开连接时，请释放服务器，且不要重放待处理的写入操作。
守护进程将提供程序的本地名称映射为公开名称。

## 线协议 API

* `encodeWire` / `decodeWire` 验证带版本的 JSON 信封。
* `canonicalJson` / `canonicalBytes` 生成确定性的 JSON 表示。
* `splitFrames` / `FrameReassembler` 使用传入的、支持认证加密的 `FrameCipher`。加密前的明文最多为 12,431 字节（一个 12 KiB 的 JSON 分块及其经过认证的头部）。活动的对端会话应共享一个 `ReassemblyBudget`，定期调用 `expire()`（返回丢弃的记录数），并在会话结束时调用 `close()`。如果有未完整接收的记录过期，且无法确定双方是否仍同步，请重新建立要求按序处理的加密会话。
* `verifyTicket` / `verifyGrant` 使用传入的 Ed25519 验证器检查所有者、实例、有效性、纪元、吊销状态和签名。
* `publicToolName` / `isPublicToolName` 验证用于命名空间路由的名称。

有关协议约定，请参阅[线协议 v1](spec/wire-v1.md)。互操作性测试向量见[测试数据](vectors/wire-v1.json)。

底层 `McpServer` 本身不负责认证。`createProvider` 负责建立经过认证的信道，并管理生命周期及领导权。
网关必须执行目录审批和授予的权限，应用必须执行自身的访问控制。即使有用户确认，也必须执行这些控制。
JSON Schema 使用 Ajv 2020-12 进行验证，仅支持受限的模式子集（不支持引用、ID、锚点、模式匹配或格式）。
Ajv 的运行时编译要求 CSP 允许生成代码。采用更严格 CSP 的应用需要使用兼容的预编译验证器。

## 变更记录

* 0.2.0：重新连接使用 `Noise_IK`，提供程序票据包含其 Noise 密钥（`nk`），因此网关重启后无需重新配对。提供程序会保存命名空间的批准授权，并在重新连接时出示。这一版本的线协议与 0.1.0 不兼容，升级后请重新配对。

## 开发

```sh
npm install
npm run test:all
npm run build
```

`npm run test:all` 运行全部 Vitest 测试套件，包括安全信道和提供程序集成测试。要快速检查线协议和 MCP 基础功能，请运行 `npm run test:quick`。

发布前必须通过全部测试。可在发布工作流的 **Run all test suites** 步骤中查看各项测试结果。
仓库中的 npm 配置保留了生成锁文件时所用的对等依赖解析方式。

采用 MPL-2.0 许可证。
