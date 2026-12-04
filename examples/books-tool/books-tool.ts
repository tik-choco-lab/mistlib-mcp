// A read-only book search tool in the style of a tc-books integration.
// Copy this file into your app and replace `books` with your own collection.
import { toolResult, type McpServer, type ToolDefinition } from "@tik-choco/mistlib-mcp/mcp";

export interface Book { id: string; title: string; author: string; year: number }

export const books: readonly Book[] = [
  { id: "b1", title: "The Little Prince", author: "Antoine de Saint-Exupéry", year: 1943 },
  { id: "b2", title: "Night Flight", author: "Antoine de Saint-Exupéry", year: 1931 },
  { id: "b3", title: "Momo", author: "Michael Ende", year: 1973 },
  { id: "b4", title: "The Neverending Story", author: "Michael Ende", year: 1979 },
  { id: "b5", title: "Pippi Longstocking", author: "Astrid Lindgren", year: 1945 },
];

export const searchBooksDefinition: ToolDefinition = {
  title: "Search books",
  description: "Find books in the collection whose title or author contains the query.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 1, maxLength: 200 },
      limit: { type: "integer", minimum: 1, maximum: 20 },
    },
    required: ["query"],
    additionalProperties: false,
  },
  // Read-only tools run without asking the user to confirm each call.
  annotations: { readOnlyHint: true, openWorldHint: false },
};

export function searchBooks(query: string, limit = 5): Book[] {
  const q = query.trim().toLowerCase();
  return books.filter(b => b.title.toLowerCase().includes(q) || b.author.toLowerCase().includes(q)).slice(0, limit);
}

/** Registers `search_books` on `server` and returns a function that removes it again. */
export function registerBookTools(server: McpServer): () => void {
  return server.registerTool("search_books", searchBooksDefinition, (args) => {
    const matches = searchBooks(args.query as string, args.limit as number | undefined);
    const text = matches.length
      ? matches.map(b => `${b.title} by ${b.author} (${b.year})`).join("\n")
      : `No books match "${args.query as string}".`;
    return toolResult({ content: [{ type: "text", text }], structuredContent: { books: matches } });
  });
}
