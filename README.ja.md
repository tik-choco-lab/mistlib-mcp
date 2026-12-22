[English](README.md) | [日本語](README.ja.md) | [简体中文](README.zh.md)

# @tik-choco/mistlib-mcp

ブラウザーアプリケーションが自身の機能を MCP ツールとして mistl に公開するための、トランスポートに依存しない TypeScript/ESM SDK です。
このパッケージは mistlib にも mistseed にも依存せず、独自のネットワークノードも作成しません。`./mistseed` アダプターは、`fromMistseed` に渡された共有ノードの関数を呼び出すだけです（そのノードを取得するための `ensureNode()` を含みます）。

例えば、帳簿管理アプリの tc-books は MCP に対応しており、mistl から tc-books の帳簿を扱えます。

AI コーディングエージェントを使う場合は、[llms.txt](llms.txt) を読ませるか、[mistlib-mcp-provider スキル](skills/mistlib-mcp-provider/SKILL.md)を導入してください。どちらも npm パッケージに含まれます。スキルは、ツールの書き方と、ゲートウェイ・ブラウザ・ペアリングコードなしでのテスト方法を扱います。

## 使い方

アプリケーションで設定済みの mistseed 共有ノードを使います。

### アプリを mistl とペアリングする

mistl でワンタイムのペアリングコードを取得し、アプリのペアリングフォームに入力します。接続が完了すると、mistl からアプリが公開しているツールを使えるようになります。

オフラインで試すには、後述の手順で[ペアリング例](examples/pairing.html)を開き、**成功するペアリングを試す**を選びます。本物のコードは不要です。

### クイックスタート

プロバイダーを作成して接続状態を表示し、読み取り専用ツールを 1 つ公開して、フォームからのペアリングとエラー表示を行う最小限の例です。ユーザーがペアリングコードを送信したら `pairFromUI(code)` を呼び出します。

ペアリング画面に、空の要素 `<p id="mcp-status" role="status"></p>`、`<p id="mcp-connection-hint" role="status"></p>`、`<p id="mcp-pairing-error" role="alert"></p>` の 3 つを追加します。接続中の状態が 30 秒続くと、mistl が開いていて両方の端末がオンラインか確認するよう案内します。接続状態が変わると案内は消えます。ペアリング画面を破棄するときは `disposePairingUI()` を呼び出します。

```ts
import { createProvider, pairingErrorMessage, statusMessage, watchConnectionHint } from "@tik-choco/mistlib-mcp";
import { fromMistseed } from "@tik-choco/mistlib-mcp/mistseed";
import * as node from "@tik-choco/mistseed/node";

const lang = "ja";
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

#### ノートの名前変更を確認する

プロバイダーの `confirm` コールバックを設定すると、書き込みの前に操作の概要を表示できます。この例では、サンプルノートの ID（`shopping`）と変更後のタイトルが表示され、ユーザーは両方を確認してから承認できます。

```ts
import { createProvider } from "@tik-choco/mistlib-mcp";
import { confirmSummary } from "@tik-choco/mistlib-mcp/mcp";
import { fromMistseed } from "@tik-choco/mistlib-mcp/mistseed";
import * as node from "@tik-choco/mistseed/node";

const lang = "ja";
const note = { id: "shopping", title: "Shopping list" };

const provider = createProvider({
  namespace: "example-notes",
  title: "Notes",
  transport: fromMistseed(node),
  confirm: (request) => !request.signal.aborted && window.confirm(confirmSummary(request, lang).text),
});

provider.registerTool("note.rename", {
  title: "ノートの名前を変更",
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

### 初回ペアリングと復旧

1. ユーザーが MCP ツールの公開を有効にしたら、その設定をアプリに保存し、プロバイダーを作成します。初期表示には `provider.status` を使い、`provider.onStatus` で状態の変化を購読します。`unpaired` の場合は、mistl でワンタイムのペアリングコードを取得し、アプリのペアリングフォームに入力するよう案内します。送信時に `provider.pair(code)` を呼び出します。
2. `connecting` では「接続中…」と表示します。`pair(code)` が正常に完了すると、ペアリングが保存されています。状態が `connected` になってから「mistl に接続済み」と表示します。
3. `pair(code)` の失敗を捕捉し、フォームは使える状態に保ちます。何も保存されずに失敗した場合、状態は `unpaired`（コードの形式が拒否された場合）または `error` です。
4. ペアリングが保存されていれば、プロバイダーの作成時に自動で再接続が始まります。アプリがプロバイダーを作成するまで SDK は再接続できません。保存した設定が有効なら、ボタンや設定画面の操作を待たずに、アプリの起動時に作成してください。ユーザーが公開を無効にしたら、設定も解除します。ペアリングは同じオリジンのアプリで共有されるため、ペアリングの有無をこの設定の代わりにしないでください。同じ状態表示を使います。15 秒以内に認証できない接続試行は `error` になり、プロバイダーは間隔を延ばしながら再試行します。保存済みのペアリングが無効になった場合やゲートウェイを切り替える場合は、`provider.unpair()` の完了を待ってから、初回ペアリングの手順を繰り返します。

`pairingErrorMessage(error, lang)` を使うと、下表のメッセージを英語（`en`）、日本語（`ja`）、中国語（`zh`）で表示できます。未対応の言語では英語で表示します。コードの期限切れや不一致がタイムアウトとして現れることもあります。`pair(code)` は 120 秒、またはゲートウェイの応答から 15 秒で打ち切り、このときの失敗にはエラーコードがありません。SDK 自身のペアリング処理は `EXPIRED` で失敗することはありません。表の該当行は、このコードを持つエラーがアプリに届いた場合のものです。

| エラーコードまたは失敗の種類 | メッセージ | 対処方法 |
| --- | --- | --- |
| `INVALID_PAIRING_CODE`（形式が無効） | 入力したコードを確認して再試行してください。 | mistl に表示されたコードと照合し、入力し直します。形式はネットワークリクエストを送る前にローカルで検証されます。 |
| `EXPIRED`（期限切れが報告された場合） | ペアリングに失敗しました。mistl で新しいコードを取得して再試行してください。 | mistl で新しいペアリングコードを取得し、すぐに送信します。 |
| `AUTH_FAILED`（認証の不一致） | ペアリングに失敗しました。mistl で新しいコードを取得して再試行してください。 | 接続先の mistl ゲートウェイで新しいコードを取得し、アプリに入力します。 |
| 通信エラーまたはタイムアウト（コードは状況による） | ペアリングに失敗しました。mistl で新しいコードを取得して再試行してください。 | ネットワーク接続と mistl にアクセスできることを確認し、新しいコードで再試行します。 |

読み取り専用ツールの完全な例は[本の検索例](examples/books-tool/books-tool.ts)を参照してください。メモリ上の小さな蔵書リストに対して `search_books` を登録し、『星の王子さま』などの検索結果を `toolResult` で返します。テストでは `tools/list` と `tools/call` を通してこのツールを呼び出しています。

接続状態のラベルを表示するには、SDK から `statusMessage` をインポートします。初期表示には `statusMessage(provider.status, lang)` を使い、更新時には `provider.onStatus` で受け取った状態を渡します。英語（`en`）、日本語（`ja`）、中国語（`zh`）に対応し、未対応の言語では英語で表示します。`statusMessage` と `pairingErrorMessage` は、`ja-JP` のような地域タグ付きのコードも受け付けます。

[ペアリング例](examples/pairing.html)を実行するには、`npm run build` で SDK をビルドし、チェックアウトしたディレクトリで `python3 -m http.server --bind 127.0.0.1` を実行して、`http://127.0.0.1:8000/examples/pairing.html` を開いてください。
ページはブラウザーの言語（英語・日本語・中国語、それ以外は英語）で開き、ページ内で選んだ言語を記憶します。ローカル URL に `?lang=en`、`?lang=ja`、`?lang=zh` を追加して指定することもできます。
**成功するペアリングを試す**を選ぶと、コードを入力しなくても、シミュレーションの接続が「接続中…」から「mistl に接続済み」に変わります。
`DEMO-STALL` を使うと、30 秒後に復旧の案内が表示されます。待っている間、デモはシミュレーションのペアリングを維持します。**接続をシミュレート**または**ペアリングを解除**を選ぶと案内が消えます。
同じ流れを 1 秒の待ち時間で試すには、ローカル URL に `?hintDelayMs=1000` を追加します（すでにクエリ文字列がある場合は `&hintDelayMs=1000` を末尾に付けます）。

`watchConnectionHint` を使うと、`connecting` が 30 秒続いたときに復旧の案内を表示できます。プロバイダーが `connecting` 以外の状態になると表示中の案内を消し、保存済みのペアリングはそのまま維持します。空文字列を渡すと対応するメッセージが消えます。UI を取り外すときは `stopWatching()` を呼び出します。`lang` オプションには `en`、`ja`、`zh` のいずれかをそのまま指定します。`ja-JP` を含むそれ以外の値では英語になります。

```js
import { watchConnectionHint, pairingErrorMessage } from "@tik-choco/mistlib-mcp";

function setupPairingUI(provider, showConnectionHint, showPairingError) {
  const stopWatching = watchConnectionHint(provider, { lang: "ja", onHint: showConnectionHint });

  return {
    async pairFromUI(code) {
      showPairingError("");
      try {
        await provider.pair(code);
      } catch (error) {
        showPairingError(pairingErrorMessage(error, "ja"));
      }
    },
    stopWatching,
  };
}
```

#### 最初の読み取り確認

サンプルのノートアプリに「mistl に接続済み」（`connected`）と表示されたら、mistl に「ノートアプリのノートを一覧表示して」と頼みます。このリクエストは、以下のコードで登録する読み取り専用の `note.list` ツールを空の引数（`{}`）で呼び出します。

ノートがあれば、mistl に一覧が表示されます。正常に空の一覧（`[]`）が返った場合は、アプリからの読み取りに成功し、ノートが 0 件だったことを示します。mistl がエラーを報告した場合やリクエストがタイムアウトした場合は、確認に失敗しています。

```ts
import { createProvider } from "@tik-choco/mistlib-mcp";
import { fromMistseed } from "@tik-choco/mistlib-mcp/mistseed";
import * as node from "@tik-choco/mistseed/node";
import { listNotes, createNote } from "./notes.js";
const provider = createProvider({ namespace: "example-notes", title: "Notes",
  transport: fromMistseed(node),
  confirm: ({ name, arguments: args, signal }) => {
    if (signal.aborted || name !== "note.create" || typeof args.title !== "string") return false;
    return window.confirm(`タイトルが ${JSON.stringify(args.title)} のノートを作成しますか？`);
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

既定の保存先はオリジン単位の `localStorage` です。ゲートウェイとのペアリング 1 件（キー `mist-mcp:v1:pairing`）をすべての名前空間で共有し、承認の権限情報は名前空間ごとに保存します。
プロバイダーの既定の Ed25519 リーフ鍵は、IndexedDB（データベース `mist-mcp-provider-v1`）に保存されるエクスポート不可の WebCrypto 秘密鍵です。
保存されたペアリングには Noise の静的秘密鍵が含まれるため、機密情報として扱ってください。同一オリジンのスクリプトは同じ信頼境界を共有します。
Web Locks は、オリジンと名前空間の組ごとにアクティブな接続を 1 つに制限します。同じ名前空間の別のプロバイダーは `connecting` のまま待機します。Web Locks が使えない場合、各プロバイダーは独立して動作するため、ゲートウェイは同じ名前空間からの重複接続を拒否する必要があります。
`status` と `onStatus` では、状態と、判明している場合はゲートウェイの DID 鍵の SHA-256 フィンガープリントを取得できます。
`dispose()` はペアリングを保持したままルームとロックを解放し、破棄したプロバイダーは再利用できません。`unpair()` はオリジンのペアリングと、この名前空間に保存された権限情報を削除して公開を停止します。`dispose()` の後では何もしないため、先に呼び出してください。
書き込みは既定で拒否されます。`confirm` オプションがなくても `createProvider` は書き込みツールや破壊的なツールを登録しますが、それらの呼び出しはすべて拒否します。ツールハンドラーは、アプリケーション固有の認可を適用し、キャンセルを確認し、変更を確定する前に状態を再検証する必要があります。
この名前空間でゲートウェイが承認した内容は、上記の保存キーを読まずに、`confirm` や読み取りハンドラーで `provider.access()` を呼び出して確認してください。保存キーは内部の形式で、変更されることがあります。有効なペアリングチケットがない場合は `undefined` を返します。それ以外の場合は、ゲートウェイの DID、チケット、現在の `catalogDigest`、`actions` を返します。`actions` は、保存された名前空間の権限情報がチケットに対応し、期限内で、現在のカタログに対して承認されている場合はその操作の一覧、それ以外は `[]` です。`actions` はアプリが許可する範囲を狭めるためだけに使ってください。権限情報の署名、失効、現在のポリシーはゲートウェイが検証し、誰が何を変更できるかはアプリが判断します。
ゲートウェイが同じノード ID のまま再起動した場合、プロバイダーは新しい `mcp.hello` を受け取った時点で古いセッションを終了して再接続します。`pagehide` では `mcp.close` を送るため、再読み込みしたページが接続する前にゲートウェイが名前空間を解放します。ページが戻る/進むキャッシュから復元された場合は再接続します。
ゲートウェイとのハンドシェイクと制御ペイロードの仕様は、[プロバイダーランタイム v1](spec/provider-runtime-v1.md) を参照してください。

## 低レベルの MCP サーバー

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

各ツールのリスクは `toolRisk(annotations)` で決まります。`readOnlyHint: true` は読み取り、それ以外で `destructiveHint: false` が指定されていれば書き込み、残りはヒントの指定がない場合も含めて破壊的な操作です。
サーバーに `confirm`（`risk` を受け取ります）がない場合、書き込みツールや破壊的なツールに対して `McpServer.registerTool` は例外を投げます。非破壊的な書き込みには `destructiveHint: false` を明示してください。
`tools/call` では、一覧に掲載されたツール定義のダイジェストを `_meta["mistl/definitionDigest"]` に指定します（`definitionDigest` を参照）。定義がその後変更されていれば、サーバーは実行を拒否します。

操作の内容をユーザーに示すには、確認リクエストを `confirmSummary(request, lang)` に渡します。ツール名、リスク、操作対象の引数（`id` や `noteId` など）、送信されるその他の引数と、そのまま表示できる `text` を返します（例: `window.confirm(confirmSummary(request, lang).text)`）。長い値は省略されます。英語（`en`）、日本語（`ja`）、中国語（`zh`）に対応し、`ja-JP` のような地域タグ付きのコードを含む未対応の言語では英語で表示します。

SDK が確認するのはツールのリスクと定義です。変更の意味や、誰が変更できるかはアプリ側で扱います。その一例が[ノート編集の例](examples/notes-tool/notes-tool.ts)です。確認画面にはノートのタイトルと、編集前後の内容を表示します。`edit_note` は `get_note` が返した版を受け取ります。ハンドラーは保存の直前に、ユーザーがまだそのノートを編集できるか、ノートが承認時の版のままかを確認し直します。どちらかを満たさない場合は何も保存しません。テストでは、確認の拒否、確認中のノート更新や編集権限の喪失、一覧取得後の定義変更を扱っています。

MCP サーバーの各インスタンスは、認証済みのピアセッション 1 つに対応します。
トランスポートは、平文のネットワークパケットではなく、完全な JSON-RPC メッセージの UTF-8 バイト列を受け渡します。
サーバーを作成する前に認可を行い、安全な通信チャネルを確立してください。切断時にはサーバーを破棄し、保留中の書き込みを再実行しないでください。
デーモンはプロバイダー内の名前を公開名に対応付けます。

## ワイヤー API

* `encodeWire` / `decodeWire` は、バージョン付きの JSON エンベロープを検証します。
* `canonicalJson` / `canonicalBytes` は、決定的な JSON 表現を生成します。
* `splitFrames` / `FrameReassembler` は、渡された認証付きの `FrameCipher` を使います。暗号は、少なくとも 12,431 バイトの平文を受け付ける必要があります（12 KiB の JSON チャンクと最大 143 バイトのヘッダー）。組み込みの Noise セッション暗号は 12,800 バイトまで受け付けます（[セキュアチャネル v1](spec/secure-channel-v1.md)）。接続中のピアセッション間で `ReassemblyBudget` を共有し、定期的に `expire()` を呼び出し、セッション終了時は `close()` を呼び出してください。`expire()` は、不完全なメッセージが 10 秒の有効期間を超えていれば再構成器を閉じて 1 を返し、それ以外は 0 を返します。この場合や `accept()` が例外を投げた場合は、新しいセッションを開始してください。
* `verifyTicket` / `verifyGrant` は、渡された Ed25519 検証器を使い、所有者、インスタンス、有効性、エポック、失効状態、署名を検証します。
* `publicToolName` は `namespace__name` 形式のルーティング名を組み立て、構成要素が不正な場合は例外を投げます。`isPublicToolName` はその名前を検査します。

仕様は [ワイヤー v1](spec/wire-v1.md)、相互運用性のテストベクターは [フィクスチャ](vectors/wire-v1.json) を参照してください。

低レベルの `McpServer` 自体は認証を行いません。`createProvider` が認証済みチャネルを確立し、ライフサイクルとリーダーシップを管理します。
ゲートウェイはカタログの承認と付与された権限を適用し、アプリケーションは独自のアクセス制御を適用する必要があります。ユーザーへの確認を行う場合も、これらの制御は必要です。
JSON Schema の検証には Ajv 2020-12 を strict モードで使用します。入力スキーマは、ルートが `type: "object"` で、16 KiB 以下である必要があり、`$ref`、`$dynamicRef`、`$id`、`$anchor`、`pattern`、`patternProperties`、`format` は使用できません。
Ajv の実行時コンパイルには、コード生成を許可する CSP が必要です。事前コンパイル済みのバリデーターを渡すオプションはないため、CSP がコード生成を禁止する環境ではツールを登録できません。

## 変更履歴

* 0.3.0：`confirmSummary`、`statusMessage`、`watchConnectionHint`、`pairingErrorMessage`、ペアリングコードの柔軟な入力（空白、ハイフン、小文字、形の似た文字）、`provider.access()` を追加しました。再起動したゲートウェイが同じノード ID を使う場合もすぐに復旧し、ページを閉じるときに `mcp.close` を送ります。0.2.0 とワイヤープロトコルの互換性があり、再ペアリングは不要です。この README のヘルパーには 0.3.0 以降が必要です。0.2.0 には含まれていません。
* 0.2.0：再接続に `Noise_IK` を使い、プロバイダーチケットにプロバイダーの Noise 鍵（`nk`）を含めるようになりました。ゲートウェイの再起動後も再ペアリングは不要です。名前空間の承認を示す権限情報はプロバイダーが保存し、再接続時に提示します。0.1.0 とはワイヤープロトコルの互換性がないため、アップグレード後は再ペアリングしてください。保存済みペアリングのチケットに `nk` がない場合、プロバイダーは `error` になります。ペアリングする前に `unpair()` を呼び出してください。

## 開発

```sh
npm install
npm run test:all
npm run build
```

`npm run test:all` は、セキュアチャネルとプロバイダーの結合試験を含むすべての Vitest スイートを実行します。通信仕様と MCP の基礎テストを短時間で確認するには、`npm run test:quick` を実行します。`npm run test` はパッケージを tarball にまとめ、すべてのエクスポートをそこから読み込むため、先に `npm run build` を実行してください。

公開には全スイートの合格が必要です。リリースワークフローの **Run all test suites** ステップで個々のテスト結果を確認できます。
リポジトリの npm 設定は、ロックファイル生成時に使用したピア依存関係の解決方法を維持します。

ライセンスは MPL-2.0 です。
