import {
  type FeatureSupport,
  getCatalogEntry,
  getFeatureSupport,
} from "@chat-adapter/catalog";
import {
  type CallToolResult,
  type McpServer,
  type RegisteredResourceTemplate,
  type RegisteredTool,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { type Adapter, ChatError } from "chat";
import {
  type ChatBinding,
  type ChatToolName,
  type ChatToolPreset,
  createTanStackTools,
  type TanStackChatToolsOptions,
  type TanStackTool,
} from "chat/ai/tanstack";
import { z } from "zod";
import { type DownloadSettings, mediaContents, mediaResult } from "./media";
import { type Guard, guardFor } from "./scope";
import {
  CHAT_TOOLS,
  type ChatMcpToolName,
  DISCOVERY,
  DOWNLOAD_ATTACHMENT,
  EXTENSIONS,
  MEDIA_TOOLS,
  OWN_TOOLS,
  RESULT_KEYS,
  type ToolSpec,
} from "./tools";

type MaybePromise<T> = T | Promise<T>;
type Callback = NonNullable<
  Parameters<RegisteredTool["update"]>[0]["callback"]
>;

/** Bots looked up by id on each call, so a host can load them lazily, per tenant. */
export interface BotSource {
  list(): MaybePromise<string[]>;
  load(id: string): MaybePromise<ChatBinding | undefined>;
}

/** A tool call, as `authorize` sees it before the tool runs. */
export interface ChatMcpToolCall {
  /** The bot id, when several bots are given. */
  bot?: string;
  input: Record<string, unknown>;
  /** The tool's name as registered, before any rename through its handle. */
  tool: ChatMcpToolName;
}

/**
 * What `registerChatTools` and `createChatMcpServer` take: one `Chat`, or several
 * by id, plus Chat SDK's own tool options. Approval is left out: MCP clients ask
 * for it from each tool's annotations.
 */
export type ChatMcpOptions = Omit<
  TanStackChatToolsOptions,
  "chat" | "overrides" | "requireApproval"
> & {
  /** Runs before every tool and every resource read, a callback replaced through its handle included, and throws to refuse the call. */
  authorize?: (call: ChatMcpToolCall) => MaybePromise<void>;
  /** The largest image or text file, in bytes, that media tools return inline; a larger one comes back as a link only. 3 MiB by default, which base64 keeps under Claude's 5 MB image limit. */
  maxInlineBytes?: number;
  /** The largest attachment or avatar, in bytes, media tools download. 20 MiB by default. */
  maxDownloadBytes?: number;
  /** Also puts media's base64 `data` in `structuredContent`, for a host that keeps only that. */
  structuredMedia?: boolean;
  /** The `fetch` media tools download URLs with, such as one that refuses private addresses. The global `fetch` by default. */
  fetch?: DownloadSettings["fetch"];
} & (
    | { chat: ChatBinding; bots?: never; botDescription?: never }
    | {
        bots: Record<string, ChatBinding> | BotSource;
        chat?: never;
        /** How the `bot` input is described to agents, such as "Channel id, from list_channels". */
        botDescription?: string;
      }
  );

/** The SDK handle of each registered tool, to rename, retitle, wrap, disable or remove it. */
export type RegisteredChatTools = Partial<
  Record<ChatMcpToolName, RegisteredTool>
>;

/** The catalog slug of each adapter chat-sdk-mcp built itself, so its catalog features can hide what it lacks. */
export const catalogSlugs = new WeakMap<ChatBinding, Record<string, string>>();

const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

function sourceOf(bots: Record<string, ChatBinding> | BotSource): BotSource {
  if (typeof bots.list === "function" && typeof bots.load === "function") {
    return bots as BotSource;
  }
  const record = bots as Record<string, ChatBinding>;
  return { list: () => Object.keys(record), load: (id) => record[id] };
}

function structured(data: unknown) {
  const structuredContent =
    data !== null && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : { result: data };
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(structuredContent) },
    ],
    structuredContent,
  };
}

function supportOf(
  adapter: Adapter,
  spec: ToolSpec,
  slug: string | undefined,
): FeatureSupport | undefined | null {
  if (spec.method && typeof adapter[spec.method] !== "function") return null;
  const entry = slug && getCatalogEntry(slug);
  const support =
    entry && spec.feature ? getFeatureSupport(entry, spec.feature) : undefined;
  return support?.status === "no" ? null : support;
}

function bindingsFor(
  chat: ChatBinding | undefined,
  source: BotSource | undefined,
  { scope, strictScope }: Pick<ChatMcpOptions, "scope" | "strictScope">,
) {
  const guards = new WeakMap<ChatBinding, Guard>();
  return {
    attachments: new ResourceTemplate(
      `chat://attachments/${source ? "{bot}/" : ""}{threadId}/{messageId}/{index}`,
      { list: undefined },
    ),
    guard: (bound: ChatBinding) => {
      let check = guards.get(bound);
      if (!check) {
        check = guardFor(bound, scope, strictScope);
        guards.set(bound, check);
      }
      return check;
    },
    resolve: async (bot: unknown) => {
      const bound = chat ?? (await source?.load(String(bot)));
      if (!bound) {
        throw new ChatError(`Unknown bot "${bot}".`, "NOT_FOUND");
      }
      await bound.initialize();
      return bound;
    },
  };
}

/**
 * Registers the `chat://` resource `download_attachment` links to, so a client
 * can load an attachment later. Each read runs `authorize` and the scope as a
 * `download_attachment` call does, but no wrapper of the host's own around
 * `registerTool`. `createChatMcpServer` registers it already.
 *
 * @example
 * ```ts
 * registerChatTools(server, { chat: bot });
 * registerChatResources(server, { chat: bot });
 * ```
 */
export function registerChatResources(
  server: Pick<McpServer, "registerResource">,
  {
    chat,
    bots,
    authorize,
    fetch,
    maxDownloadBytes = MAX_DOWNLOAD_BYTES,
    ...options
  }: ChatMcpOptions,
): RegisteredResourceTemplate {
  const { attachments, guard, resolve } = bindingsFor(
    chat,
    chat ? undefined : sourceOf(bots),
    options,
  );
  return server.registerResource(
    "attachment",
    attachments,
    {
      title: "Attachment",
      description:
        "A chat message's attachment, downloaded with the platform's credentials",
    },
    async (uri, variables) => {
      const { bot, threadId, messageId, index } = Object.fromEntries(
        Object.entries(variables).map(([name, value]) => [
          name,
          decodeURIComponent(String(value)),
        ]),
      );
      const input = {
        threadId: String(threadId),
        messageId: String(messageId),
        index: Number(index),
      };
      await authorize?.({ bot, tool: DOWNLOAD_ATTACHMENT.name, input });
      const bound = await resolve(bot);
      const media = await DOWNLOAD_ATTACHMENT.download(
        bound,
        input,
        guard(bound),
        { fetch, maxDownloadBytes },
      );
      return { contents: [mediaContents(uri.href, media)] };
    },
  );
}

/**
 * Registers Chat SDK's tools, `list_adapters` and, with several bots, `list_bots`
 * on an MCP server. Each tool also takes a `bot` when several are given.
 *
 * @example
 * ```ts
 * const server = new McpServer({ name: "my-app", version: "1.0.0" });
 * registerChatTools(server, { chat: bot, preset: "reader" });
 * ```
 */
export function registerChatTools(
  server: Pick<McpServer, "registerTool">,
  {
    chat,
    bots,
    botDescription,
    authorize,
    maxInlineBytes,
    maxDownloadBytes = MAX_DOWNLOAD_BYTES,
    structuredMedia,
    fetch,
    ...options
  }: ChatMcpOptions,
): RegisteredChatTools {
  const source = chat ? undefined : sourceOf(bots);
  const { attachments, guard, resolve } = bindingsFor(chat, source, options);
  const presets = options.preset && [options.preset].flat();
  const botInput = z
    .string()
    .describe(botDescription ?? "Bot id, as list_bots names it");
  const toolsets = new WeakMap<ChatBinding, Map<string, TanStackTool>>();
  const tools: RegisteredChatTools = {};
  const listed = new Map<
    ToolSpec,
    { tool: RegisteredTool | undefined; name: string | null }
  >();

  const toolset = (bound: ChatBinding) => {
    let byName = toolsets.get(bound);
    if (!byName) {
      byName = new Map(
        createTanStackTools({
          ...options,
          chat: bound,
          requireApproval: false,
        }).map((tool) => [tool.name, tool]),
      );
      toolsets.set(bound, byName);
    }
    return byName;
  };

  const authorized = (tool: ChatMcpToolName, callback: Callback): Callback =>
    authorize
      ? async (args, ctx) => {
          const { bot, ...input } = args as Record<string, unknown> & {
            bot?: string;
          };
          await authorize({ bot, tool, input });
          return callback(args, ctx);
        }
      : callback;

  const register = (
    spec: ToolSpec,
    description: string,
    input: z.ZodObject,
    run: (
      bound: ChatBinding,
      input: Record<string, unknown>,
      bot: unknown,
    ) => Promise<CallToolResult>,
  ) => {
    const name = spec.name as ChatMcpToolName;
    const tool = server.registerTool(
      name,
      {
        title: spec.title,
        description,
        inputSchema: source ? input.extend({ bot: botInput }) : input,
        annotations: spec.annotations,
      },
      authorized(name, async (input) => {
        const { bot, ...args } = input as Record<string, unknown>;
        return run(await resolve(bot), args, bot);
      }),
    );
    const entry = { tool, name: name as string | null };
    const update = tool?.update;
    if (update) {
      tool.update = (updates) => {
        update.call(tool, {
          ...updates,
          ...(updates.callback && {
            callback: authorized(name, updates.callback),
          }),
        });
        if (updates.name !== undefined) entry.name = updates.name;
      };
    }
    tools[name] = tool;
    return entry;
  };

  for (const tool of createTanStackTools({
    ...options,
    chat: chat ?? ({} as ChatBinding),
    requireApproval: false,
  })) {
    const name = tool.name as ChatToolName;
    const spec: ToolSpec | undefined =
      CHAT_TOOLS[name as keyof typeof CHAT_TOOLS];
    if (!spec) continue;
    const extension = EXTENSIONS[name];
    const key = RESULT_KEYS[name];
    const input = tool.inputSchema as z.ZodObject;
    listed.set(
      spec,
      register(
        spec,
        tool.description,
        extension ? input.extend(extension.input) : input,
        async (bound, args) => {
          const extended = await extension?.run(bound, args, guard(bound));
          if (extended !== undefined) return structured(extended);
          const result = await toolset(bound).get(name)?.execute(args);
          return structured(key ? { [key]: result } : result);
        },
      ),
    );
  }

  for (const own of OWN_TOOLS) {
    if (
      presets &&
      !own.presets.some((preset: ChatToolPreset) => presets.includes(preset))
    ) {
      continue;
    }
    listed.set(
      own,
      register(own, own.description, own.input, async (bound, args) =>
        structured(await own.run(bound, args as never, guard(bound))),
      ),
    );
  }

  for (const media of MEDIA_TOOLS) {
    listed.set(
      media,
      register(
        media,
        media.description,
        media.input,
        async (bound, args, bot) => {
          const found = await media.download(
            bound,
            args as never,
            guard(bound),
            { fetch, maxDownloadBytes },
          );
          if (!found) return structured({ [media.key]: null });
          const uri =
            "url" in found
              ? found.url
              : attachments.uriTemplate.expand({
                  bot: String(bot),
                  threadId: String(args.threadId),
                  messageId: String(args.messageId),
                  index: String(args.index),
                });
          return mediaResult(media.key, uri, found, {
            maxInlineBytes,
            structuredMedia,
          });
        },
      ),
    );
  }

  register(
    { name: "list_adapters", title: "List adapters", annotations: DISCOVERY },
    "List the chat adapters this server reaches, each with the tools that work on it and, under partial, what limits a tool there, such as history read from a cache. Thread and channel ids start with the adapter name.",
    z.object({}),
    async (bound) => {
      const slugs = catalogSlugs.get(bound) ?? {};
      return structured({
        adapters: Object.keys(bound.webhooks).map((name) => {
          const adapter = bound.getAdapter(name as never) as Adapter;
          const available = [...listed].flatMap(
            ([spec, { tool, name: current }]) => {
              const support =
                current && tool?.enabled !== false
                  ? supportOf(adapter, spec, slugs[name])
                  : null;
              return current && support !== null ? [{ current, support }] : [];
            },
          );
          return {
            name,
            userName: adapter.userName,
            tools: available.map(({ current }) => current),
            partial: Object.fromEntries(
              available.flatMap(({ current, support }) =>
                support?.status === "partial"
                  ? [[current, support.label ?? support.status]]
                  : [],
              ),
            ),
          };
        }),
      });
    },
  );

  if (source) {
    tools.list_bots = server.registerTool(
      "list_bots",
      {
        title: "List bots",
        description:
          "List the bots this server reaches. Every other tool takes one of these ids as bot.",
        inputSchema: z.object({}),
        annotations: DISCOVERY,
      },
      authorized("list_bots", async () =>
        structured({ bots: await source.list() }),
      ),
    );
  }

  return tools;
}
