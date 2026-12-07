// A note editing tool for a sample notes app.
// Copy this file into your app and replace `NoteStore` with your own storage and access rules.
//
// The SDK already refuses write tools without a confirmation hook and refuses calls
// made against a tool definition that changed after it was listed. This example adds
// the parts only the app can do:
// - the confirmation shows the note's title and its content before and after the edit;
// - just before saving, the handler checks again that the user may edit the note and
//   that the note is still at the version the user approved.
import { confirmSummary, toolResult, type ConfirmRequest, type McpServer, type ToolDefinition } from "@tik-choco/mistlib-mcp/mcp";

export interface Note { id: string; title: string; body: string; version: number; editors: Set<string> }

/** In-memory notes. Replace with your app's storage. */
export class NoteStore {
  private readonly notes = new Map<string, Note>();
  add(note: Omit<Note, "version" | "editors"> & { editors: Iterable<string> }): Note {
    const stored: Note = { ...note, version: 1, editors: new Set(note.editors) };
    this.notes.set(note.id, stored);
    return stored;
  }
  get(id: string): Readonly<Note> | undefined { return this.notes.get(id); }
  canEdit(user: string, id: string): boolean { return this.notes.get(id)?.editors.has(user) === true; }
  /** Save a new body. Also used by other parts of the app, so the version moves on. */
  update(id: string, body: string): Note {
    const note = this.notes.get(id);
    if (!note) throw new Error("No such note");
    note.body = body; note.version++;
    return note;
  }
  revoke(user: string, id: string): void { this.notes.get(id)?.editors.delete(user); }
}

export const getNoteDefinition: ToolDefinition = {
  title: "Get a note",
  description: "Read a note, including the version to pass to edit_note.",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string", minLength: 1, maxLength: 100 } },
    required: ["id"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

export const editNoteDefinition: ToolDefinition = {
  title: "Edit a note",
  description: "Replace a note's content. Pass the version returned by get_note; the edit is refused if the note has changed since.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", minLength: 1, maxLength: 100 },
      version: { type: "integer", minimum: 1 },
      body: { type: "string", maxLength: 10000 },
    },
    required: ["id", "version", "body"],
    additionalProperties: false,
  },
  // A non-destructive write: the user is asked to confirm every call.
  annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

const labels = {
  en: { heading: "Edit note", sep: ": ", quote: ["“", "”"], before: "Before", after: "After", empty: "(empty)" },
  ja: { heading: "ノートを編集", sep: "：", quote: ["「", "」"], before: "変更前", after: "変更後", empty: "（空）" },
  zh: { heading: "编辑笔记", sep: "：", quote: ["“", "”"], before: "修改前", after: "修改后", empty: "（空）" },
};

function pick(lang: string) {
  const base = lang.toLowerCase().split("-")[0];
  return base === "ja" || base === "zh" ? labels[base] : labels.en;
}

/** Confirmation text naming the note and showing its content before and after the edit. */
export function describeNoteEdit(note: Pick<Note, "title" | "body">, body: string, lang = "en"): string {
  const l = pick(lang);
  const show = (text: string) => text === "" ? l.empty : text;
  return `${l.heading}${l.sep}${l.quote[0]}${note.title}${l.quote[1]}\n\n` +
    `${l.before}${l.sep.trimEnd()}\n${show(note.body)}\n\n${l.after}${l.sep.trimEnd()}\n${show(body)}`;
}

export type Ask = (text: string, signal: AbortSignal) => boolean | Promise<boolean>;

/**
 * A `confirm` hook for the server or provider. Edits to notes the user cannot edit, or
 * calls based on an outdated version, are refused without asking. Other write tools fall
 * back to `confirmSummary`.
 */
export function noteConfirm(store: NoteStore, user: () => string, ask: Ask, lang = "en") {
  return async (request: ConfirmRequest): Promise<boolean> => {
    if (request.signal.aborted) return false;
    if (request.name !== "edit_note") return await ask(confirmSummary(request, lang).text, request.signal) === true;
    const { id, version, body } = request.arguments as { id: string; version: number; body: string };
    const note = store.get(id);
    if (!note || !store.canEdit(user(), id) || note.version !== version) return false;
    return await ask(describeNoteEdit(note, body, lang), request.signal) === true && !request.signal.aborted;
  };
}

/** Registers `get_note` and `edit_note` on `server` and returns a function that removes them again. */
export function registerNoteTools(server: McpServer, store: NoteStore, user: () => string): () => void {
  // Registered first: without a confirmation hook this throws before anything is added.
  const removeEdit =server.registerTool("edit_note", editNoteDefinition, ({ id, version, body }, { signal }) => {
    signal.throwIfAborted();
    // Check again right before saving: the user may have lost access, or the note may
    // have changed, while the confirmation was open.
    const note = store.get(id as string);
    if (!note || !store.canEdit(user(), note.id))
      return toolResult({ isError: true, content: [{ type: "text", text: "Note not found. Nothing was saved." }] });
    if (note.version !== version)
      return toolResult({ isError: true, content: [{ type: "text",
        text: `The note changed (now version ${note.version}). Nothing was saved. Read it again and retry.` }] });
    const saved = store.update(note.id, body as string);
    return toolResult({ content: [{ type: "text", text: `Saved “${saved.title}” (version ${saved.version}).` }],
      structuredContent: { id: saved.id, version: saved.version } });
  });
  const removeGet = server.registerTool("get_note", getNoteDefinition, ({ id }) => {
    const note = store.get(id as string);
    if (!note || !store.canEdit(user(), note.id))
      return toolResult({ isError: true, content: [{ type: "text", text: "Note not found." }] });
    const { title, body, version } = note;
    return toolResult({ content: [{ type: "text", text: `${title} (version ${version})\n${body}` }],
      structuredContent: { id: note.id, title, body, version } });
  });
  return () => { removeEdit(); removeGet(); };
}
