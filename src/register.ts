import {
  type FeatureSupport,
  getCatalogEntry,
  getFeatureSupport,
} from "@chat-adapter/catalog";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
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
import { type Guard, guardFor } from "./scope";
import {
  CHAT_TOOLS,
  type ChatMcpToolName,
  DISCOVERY,
  EXTENSIONS,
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
  /** Runs before every tool, a callback replaced through its handle included, and throws to refuse the call. */
  authorize?: (call: ChatMcpToolCall) => MaybePromise<void>;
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
  { chat, bots, botDescription, authorize, ...options }: ChatMcpOptions,
): RegisteredChatTools {
  const source = chat ? undefined : sourceOf(bots);
  const presets = options.preset && [options.preset].flat();
  const botInput = z
    .string()
    .describe(botDescription ?? "Bot id, as list_bots names it");
  const toolsets = new WeakMap<ChatBinding, Map<string, TanStackTool>>();
  const guards = new WeakMap<ChatBinding, Guard>();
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

  const guard = (bound: ChatBinding) => {
    let check = guards.get(bound);
    if (!check) {
      check = guardFor(bound, options.scope, options.strictScope);
      guards.set(bound, check);
    }
    return check;
  };

  const resolve = async (bot: unknown) => {
    if (chat) return chat;
    const bound = await source?.load(String(bot));
    if (!bound) {
      throw new ChatError(`Unknown bot "${bot}".`, "NOT_FOUND");
    }
    return bound;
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
    run: (bound: ChatBinding, input: Record<string, unknown>) => unknown,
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
        const bound = await resolve(bot);
        await bound.initialize();
        return structured(await run(bound, args));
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
          if (extended !== undefined) return extended;
          const result = await toolset(bound).get(name)?.execute(args);
          return key ? { [key]: result } : result;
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
      register(own, own.description, own.input, (bound, args) =>
        own.run(bound, args as never, guard(bound)),
      ),
    );
  }

  register(
    { name: "list_adapters", title: "List adapters", annotations: DISCOVERY },
    "List the chat adapters this server reaches, each with the tools that work on it and, under partial, what limits a tool there, such as history read from a cache. Thread and channel ids start with the adapter name.",
    z.object({}),
    (bound) => {
      const slugs = catalogSlugs.get(bound) ?? {};
      return {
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
      };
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
