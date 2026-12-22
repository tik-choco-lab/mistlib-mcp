[English](README.md) | [日本語](README.ja.md) | [简体中文](README.zh.md)

# @tik-choco/mistlib-mcp

这是一个独立于传输层的 TypeScript/ESM SDK，供浏览器应用将自身功能作为 MCP 工具发布给 mistl。
此软件包不依赖 mistlib 或 mistseed，也不会创建自己的网络节点。`./mistseed` 适配器只调用你传给 `fromMistseed` 的共享节点函数，其中包括用于获取该节点的 `ensureNode()`。

例如，记账应用 tc-books 支持 MCP，因此 mistl 可以处理你在 tc-books 中的账本。

使用 AI 编程代理时，可以让它读取 [llms.txt](llms.txt)，或安装 [mistlib-mcp-provider 技能](skills/mistlib-mcp-provider/SKILL.md)。两者都包含在 npm 包中。该技能介绍如何编写工具，以及如何在没有网关、浏览器或配对码的情况下测试它们。

## 用法

使用应用中已配置的 mistseed 共享节点。

### 将应用与 mistl 配对

从 mistl 获取一次性配对码，并填入应用的配对表单。连接成功后，mistl 就能使用应用发布的工具。

要离线体验配对，请按下文的步骤打开[配对示例](examples/pairing.html)，然后选择 **体验成功配对**。无需真实配对码。

### 快速开始

下面的最小示例会创建提供程序、显示连接状态、发布一个只读工具，并通过表单进行配对和错误提示。用户提交配对码时调用 `pairFromUI(code)`。

在配对界面中添加三个空元素：`<p id="mcp-status" role="status"></p>`、`<p id="mcp-connection-hint" role="status"></p>` 和 `<p id="mcp-pairing-error" role="alert"></p>`。连接持续 30 秒时，提示用户确认 mistl 已打开且两台设备均已联网。连接状态改变后，提示会消失。移除配对界面时，请调用 `disposePairingUI()`。

```ts
import { createProvider, pairingErrorMessage, statusMessage, watchConnectionHint } from "@tik-choco/mistlib-mcp";
import { fromMistseed } from "@tik-choco/mistlib-mcp/mistseed";
import * as node from "@tik-choco/mistseed/node";

const lang = "zh";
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
  namespace: "example-notes",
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

1. 用户启用 MCP 工具发布时，在应用中保存该设置，并创建提供程序。通过 `provider.status` 获取初始状态，并用 `provider.onStatus` 订阅状态变化。如果状态为 `unpaired`，提示用户从 mistl 获取一次性配对码，并填入应用的配对表单。提交时调用 `provider.pair(code)`。
2. 状态为 `connecting` 时显示“正在连接…”。`pair(code)` 成功返回表示配对信息已保存。等到状态变为 `connected` 后，再显示“已连接到 mistl”。
3. 捕获 `pair(code)` 的拒绝，并保持表单可用。如果失败时没有保存任何内容，状态为 `unpaired`（配对码格式被拒绝）或 `error`。
4. 如果已有保存的配对信息，创建提供程序时会自动开始重新连接。在应用创建提供程序之前，SDK 无法重新连接。因此，只要保存的设置为启用，就应在应用启动时创建提供程序，而不要等用户点击按钮或打开设置页面。用户停用发布时，请清除该设置。同源的应用共享配对信息，因此不要用是否已配对来代替该设置。沿用相同的状态显示方式。15 秒内未完成认证的连接尝试会变为 `error`，提供程序会以逐渐增大的间隔重试。如果保存的配对已失效，或用户想切换网关，请等待 `provider.unpair()` 完成，再重复首次配对流程。

使用 `pairingErrorMessage(error, lang)` 可以用英语（`en`）、日语（`ja`）或中文（`zh`）显示下表中的消息。不支持的语言默认使用英语。配对码过期或不匹配也可能表现为超时：`pair(code)` 会在 120 秒后，或网关应答 15 秒后放弃，此时的拒绝不带错误代码。SDK 自身的配对流程不会以 `EXPIRED` 拒绝；表中该行适用于带有此代码的错误传到应用的情况。

| 错误代码或故障类型 | 消息 | 恢复步骤 |
| --- | --- | --- |
| `INVALID_PAIRING_CODE`（格式无效） | 请检查输入的配对码后重试。 | 核对 mistl 显示的配对码，然后重新输入。格式会在发出网络请求前在本地检查。 |
| `EXPIRED`（报告已过期） | 配对失败。请从 mistl 获取新的配对码后重试。 | 从 mistl 获取新的配对码并尽快提交。 |
| `AUTH_FAILED`（身份验证不匹配） | 配对失败。请从 mistl 获取新的配对码后重试。 | 从要连接的 mistl 网关获取新的配对码，并在应用中输入。 |
| 传输失败或超时（错误代码视情况而定） | 配对失败。请从 mistl 获取新的配对码后重试。 | 检查网络连接并确认可以访问 mistl，然后使用新的配对码重试。 |

完整的只读工具示例请参见[图书搜索示例](examples/books-tool/books-tool.ts)。它基于内存中的一小份藏书列表注册 `search_books`，并用 `toolResult` 返回《小王子》等搜索结果。其测试通过 `tools/list` 和 `tools/call` 调用该工具。

从 SDK 导入 `statusMessage` 即可显示连接状态标签。初次显示时使用 `statusMessage(provider.status, lang)`，更新时传入 `provider.onStatus` 回调收到的状态。支持英语（`en`）、日语（`ja`）和中文（`zh`），不支持的语言默认显示英语。`statusMessage` 和 `pairingErrorMessage` 也接受 `zh-CN` 这类带地区标记的代码。

要运行[配对示例](examples/pairing.html)，请运行 `npm run build` 构建 SDK，在检出目录运行 `python3 -m http.server --bind 127.0.0.1`，然后打开 `http://127.0.0.1:8000/examples/pairing.html`。
页面会以浏览器语言（英语、日语或中文，其他语言回退为英语）打开，并记住你在页面上选择的语言。也可在本地 URL 末尾添加 `?lang=en`、`?lang=ja` 或 `?lang=zh`。
选择 **体验成功配对**，无需输入配对码即可看到模拟连接从“正在连接…”变为“已连接到 mistl”。
使用 `DEMO-STALL` 可在 30 秒后看到恢复提示。等待期间，演示会保持模拟配对。选择 **模拟连接** 或 **取消配对** 即可清除提示。
如需用 1 秒的延迟体验同样的流程，请在本地 URL 末尾添加 `?hintDelayMs=1000`（如果 URL 已有查询字符串，则添加 `&hintDelayMs=1000`）。

使用 `watchConnectionHint` 可在 `connecting` 状态持续 30 秒后显示恢复提示。提供程序离开 `connecting` 状态时，监视器会清除已显示的提示，已保存的配对信息保持不变。传入空字符串即可清除对应消息。移除界面时调用 `stopWatching()`。其 `lang` 选项只接受 `en`、`ja` 或 `zh`；其他值（包括 `zh-CN`）使用英语。

```js
import { watchConnectionHint, pairingErrorMessage } from "@tik-choco/mistlib-mcp";

function setupPairingUI(provider, showConnectionHint, showPairingError) {
  const stopWatching = watchConnectionHint(provider, { lang: "zh", onHint: showConnectionHint });

  return {
    async pairFromUI(code) {
      showPairingError("");
      try {
        await provider.pair(code);
      } catch (error) {
        showPairingError(pairingErrorMessage(error, "zh"));
      }
    },
    stopWatching,
  };
}
```

#### 首次只读检查

示例笔记应用显示“已连接到 mistl”（`connected`）后，请对 mistl 说“列出我在笔记应用里的笔记”。此请求会使用空参数（`{}`）调用下方代码注册的只读工具 `note.list`。

如果应用中有笔记，mistl 应列出这些笔记。成功返回空列表（`[]`）表示已成功读取应用中的笔记，当前共有 0 条。如果 mistl 报错或请求超时，则检查失败。

```ts
import { createProvider } from "@tik-choco/mistlib-mcp";
import { fromMistseed } from "@tik-choco/mistlib-mcp/mistseed";
import * as node from "@tik-choco/mistseed/node";
import { listNotes, createNote } from "./notes.js";
const provider = createProvider({ namespace: "example-notes", title: "Notes",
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

默认存储是按源隔离的 `localStorage`：各命名空间共用一份网关配对信息（键 `mist-mcp:v1:pairing`），批准授权则按命名空间分别保存。
提供程序的默认 Ed25519 叶密钥是存储在 IndexedDB（数据库 `mist-mcp-provider-v1`）中的不可导出 WebCrypto 私钥。
保存的配对信息包含 Noise 静态私钥，必须保密。同源脚本共享这一信任边界。
Web Locks 将每个源和命名空间组合的活动连接限制为一个；同一命名空间的其他提供程序会停留在 `connecting` 状态等待。如果 Web Locks 不可用，各提供程序会独立运行，网关必须拒绝同一命名空间的重复活动连接。
`status` 和 `onStatus` 提供状态，以及（已知时）网关 DID 密钥的 SHA-256 指纹。
`dispose()` 释放房间和锁，同时保留配对信息，已释放的提供程序不能再次使用。`unpair()` 删除该源的配对信息和本命名空间保存的授权，并停止发布；它在 `dispose()` 之后不执行任何操作，因此请先调用它。
默认拒绝写入：即使没有 `confirm` 选项，`createProvider` 仍会注册写入和破坏性工具，但会拒绝对它们的所有调用。工具处理函数仍须执行应用自身的授权检查、检查操作是否已取消，并在提交更改前重新验证状态。
要确认网关为该命名空间批准了什么，请在 `confirm` 和只读处理函数中调用 `provider.access()`，不要读取上述存储键；这些键属于内部格式，可能会变化。当前没有有效的配对票据时，它返回 `undefined`；否则返回网关 DID、票据、当前的 `catalogDigest` 和 `actions`。如果保存的命名空间授权与票据对应、未过期且针对当前目录获得批准，`actions` 为该授权的操作列表，否则为 `[]`。`actions` 只能用来缩小应用允许的范围。授权的签名、撤销和当前策略由网关验证，谁可以更改什么由应用决定。
如果网关以相同的节点 ID 重启，提供程序会在收到新的 `mcp.hello` 时立即结束旧会话并重新连接。触发 `pagehide` 时它会发送 `mcp.close`，使网关在重新加载的页面连接之前释放命名空间；页面从往返缓存恢复时会重新连接。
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
如果服务器没有 `confirm` 函数（它接收 `risk`），`McpServer.registerTool` 在注册写入或破坏性工具时会抛出异常。非破坏性写入应显式设置 `destructiveHint: false`。
`tools/call` 必须在 `_meta["mistl/definitionDigest"]` 中携带列表所示工具定义的摘要（参见 `definitionDigest`）。如果工具定义后来发生了变化，服务器会拒绝执行。

如需向用户说明某次调用的作用，可将确认请求传给 `confirmSummary(request, lang)`。它返回工具名、风险级别、目标参数（如 `id` 或 `noteId`）、其余要发送的参数，以及可直接显示的 `text`（例如 `window.confirm(confirmSummary(request, lang).text)`）。过长的值会被截断。支持英语（`en`）、日语（`ja`）和中文（`zh`），不支持的语言（包括 `zh-CN` 这类带地区标记的代码）默认显示英语。

SDK 负责检查工具的风险级别和定义；某项修改的含义以及谁可以修改，由应用自行处理。[笔记编辑示例](examples/notes-tool/notes-tool.ts)展示了其中一种做法。其确认框会显示笔记标题以及编辑前后的内容。`edit_note` 接收 `get_note` 返回的版本号。处理函数在保存前会再次确认用户仍可编辑该笔记，且笔记仍是用户批准时的版本。任一条件不满足时，不保存任何内容。其测试涵盖确认被拒绝、确认期间笔记被修改或失去编辑权限，以及列出工具后定义被更改等情况。

每个 MCP 服务器实例仅用于一个已认证的对端会话。传输层传递完整 JSON-RPC 消息的 UTF-8 字节，而非明文网络数据包。
创建服务器前，请完成授权并建立安全信道。断开连接时，请释放服务器，且不要重放待处理的写入操作。
守护进程将提供程序的本地名称映射为公开名称。

## 线协议 API

* `encodeWire` / `decodeWire` 验证带版本的 JSON 信封。
* `canonicalJson` / `canonicalBytes` 生成确定性的 JSON 表示。
* `splitFrames` / `FrameReassembler` 使用传入的、支持认证加密的 `FrameCipher`。加密器必须至少接受 12,431 字节的明文（一个 12 KiB 的 JSON 分块加最多 143 字节的头部）；内置的 Noise 会话加密器最多接受 12,800 字节（见[安全信道 v1](spec/secure-channel-v1.md)）。活动的对端会话应共享一个 `ReassemblyBudget`，定期调用 `expire()`，并在会话结束时调用 `close()`。当未接收完整的消息超过 10 秒有效期时，`expire()` 会关闭重组器并返回 1，否则返回 0。发生这种情况或 `accept()` 抛出异常后，请开始新的会话。
* `verifyTicket` / `verifyGrant` 使用传入的 Ed25519 验证器检查所有者、实例、有效性、纪元、吊销状态和签名。
* `publicToolName` 构造 `namespace__name` 形式的路由名称，组成部分无效时抛出异常；`isPublicToolName` 检查此类名称。

有关协议约定，请参阅[线协议 v1](spec/wire-v1.md)。互操作性测试向量见[测试数据](vectors/wire-v1.json)。

底层 `McpServer` 本身不负责认证。`createProvider` 负责建立经过认证的信道，并管理生命周期及领导权。
网关必须执行目录审批和授予的权限，应用必须执行自身的访问控制。即使有用户确认，也必须执行这些控制。
JSON Schema 使用严格模式的 Ajv 2020-12 进行验证。输入模式的根必须为 `type: "object"`，大小不超过 16 KiB，且不能使用 `$ref`、`$dynamicRef`、`$id`、`$anchor`、`pattern`、`patternProperties` 或 `format`。
Ajv 的运行时编译要求 CSP 允许生成代码。没有用于传入预编译验证器的选项，因此在 CSP 禁止生成代码的环境中无法注册工具。

## 变更记录

* 0.3.0：新增 `confirmSummary`、`statusMessage`、`watchConnectionHint`、`pairingErrorMessage`、宽松的配对码输入（空格、连字符、小写和形近字符）以及 `provider.access()`。重启后的网关沿用相同节点 ID 时，提供程序会立即恢复；页面关闭时会发送 `mcp.close`。线协议与 0.2.0 兼容，无需重新配对。本 README 中的辅助函数需要 0.3.0 或更高版本；0.2.0 不包含它们。
* 0.2.0：重新连接使用 `Noise_IK`，提供程序票据包含其 Noise 密钥（`nk`），因此网关重启后无需重新配对。提供程序会保存命名空间的批准授权，并在重新连接时出示。这一版本的线协议与 0.1.0 不兼容，升级后请重新配对。如果已保存配对信息中的票据没有 `nk`，提供程序会进入 `error` 状态；请先调用 `unpair()` 再配对。

## 开发

```sh
npm install
npm run test:all
npm run build
```

`npm run test:all` 运行全部 Vitest 测试套件，包括安全信道和提供程序集成测试。要快速检查线协议和 MCP 基础功能，请运行 `npm run test:quick`。`npm run test` 还会将包打成 tarball 并从中导入所有导出项，因此请先运行 `npm run build`。

发布前必须通过全部测试。可在发布工作流的 **Run all test suites** 步骤中查看各项测试结果。
仓库中的 npm 配置保留了生成锁文件时所用的对等依赖解析方式。

采用 MPL-2.0 许可证。
