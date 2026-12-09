# chat-sdk-mcp

> npm package: [`chat-sdk-mcp`](https://www.npmjs.com/package/chat-sdk-mcp)

[![npm version](https://img.shields.io/npm/v/chat-sdk-mcp?style=flat-square&logo=npm&logoColor=white&labelColor=000&color=000)](https://www.npmjs.com/package/chat-sdk-mcp)
[![npm downloads](https://img.shields.io/npm/dm/chat-sdk-mcp?style=flat-square&labelColor=000&color=000)](https://www.npmjs.com/package/chat-sdk-mcp)
[![MIT License](https://img.shields.io/badge/License-MIT-000?style=flat-square&logo=opensourceinitiative&logoColor=white&labelColor=000&color=000)](./LICENSE)

MCP server for [Chat SDK](https://chat-sdk.dev). It gives AI agents the chat channels your bot already has, Slack, Telegram, WhatsApp, Teams or any other adapter, through the tools Chat SDK defines in `chat/ai`: read threads and messages, post, reply, edit, delete, react, open DMs and look users up. It runs over stdio or Streamable HTTP, as a CLI, inside your own MCP server, or as a serverless route.

## Installation

```bash
pnpm add chat-sdk-mcp chat @modelcontextprotocol/server zod
```

Add the adapters your bot uses, such as `@chat-adapter/slack`. ESM only, Node >= 20. `chat`, `@modelcontextprotocol/server` and `zod` are peers, so you control their versions and keep one copy of each.

## Usage

### From an MCP client

Point `CHAT_MCP_ADAPTERS` at the catalog adapters you use. Each one reads its own variables, the same ones it reads in a bot:

```json
{
  "mcpServers": {
    "chat": {
      "command": "npx",
      "args": ["chat-sdk-mcp"],
      "env": {
        "CHAT_MCP_ADAPTERS": "slack,telegram",
        "SLACK_BOT_TOKEN": "xoxb-…",
        "SLACK_SIGNING_SECRET": "…",
        "TELEGRAM_BOT_TOKEN": "…"
      }
    }
  }
}
```

Run it from the project that has `chat-sdk-mcp` and the adapters installed. A missing adapter fails at startup with the package to install.

### Inside your own MCP server

`registerChatTools` adds the tools to any MCP server, next to your own:

```typescript
import { McpServer } from "@modelcontextprotocol/server";
import { CHAT_MCP_INSTRUCTIONS, registerChatTools } from "chat-sdk-mcp";
import { bot } from "./lib/bot";

const server = new McpServer(
  { name: "my-app", version: "1.0.0" },
  { instructions: CHAT_MCP_INSTRUCTIONS },
);

const tools = registerChatTools(server, { chat: bot, preset: "reader" });
tools.fetch_messages?.update({ description: "Read a support conversation." });
```

It returns the SDK handle of each tool, so you can rename, describe, wrap, disable or remove any of them. A handle's `inputSchema` is the tool's zod object: extend it in `update({ paramsSchema })` to keep chat-sdk-mcp's field descriptions.

`registerChatTools` takes anything with a `registerTool(name, config, callback)`, such as a tool catalog of your own. What that returns becomes the handle, so return `{}` when you have none. To serve the `chat://` links `download_attachment` returns, also call `registerChatResources(server, options)`; `createChatMcpServer` does.

### Authorizing calls

`authorize` runs before every tool and before the bot loads, and throws to refuse the call. It also guards a callback you put in through a handle, and every read of an attachment link through `registerChatResources`, as a call to `download_attachment`:

```typescript
registerChatTools(server, {
  bots,
  authorize: async ({ bot, tool, input }) => {
    if (input.threadId && !(await keepsThread(bot, input.threadId))) {
      throw new ChatError("Conversation not found", "NOT_FOUND");
    }
  },
  scope: false,
});
```

`scope` confines the tools to one thread or channel; `authorize` decides per call, as a host serving several tenants needs. When it or your `BotSource` confines each call, set `scope: false`, so Chat SDK does not warn that its tools ran unscoped.

### Hosts that keep their own messages

The write tools post, edit, delete and react through the adapter alone, so an app that stores its conversations would fall out of step. Remove them, or run them through your app with `update({ callback })`:

```typescript
for (const name of [
  "post_message",
  "post_channel_message",
  "send_direct_message",
] as const) {
  tools[name]?.remove();
}
```

A host that names its bots another way, such as with a `list_channels` tool of its own, removes `list_bots` the same way and describes the input with `botDescription`.

### Serverless

`createChatMcpHandler` serves the tools over Streamable HTTP, statelessly, from any `fetch` runtime: Vercel Functions, Next.js route handlers, Hono, Bun or Workers with `nodejs_compat`, for the media tools' `Buffer`.

```typescript title="app/api/mcp/route.ts"
import { createChatMcpHandler } from "chat-sdk-mcp";
import { bot } from "@/lib/bot";

const mcp = createChatMcpHandler({ chat: bot });

export async function POST(request: Request): Promise<Response> {
  if (
    request.headers.get("authorization") !== `Bearer ${process.env.MCP_TOKEN}`
  ) {
    return new Response("Unauthorized", { status: 401 });
  }
  return mcp.fetch(request);
}
```

The handler checks no credentials, so authenticate the request first. With Vercel's [`mcp-handler`](https://github.com/vercel/mcp-handler), register the tools on the server it gives you:

```typescript
import { createMcpHandler } from "mcp-handler";
import { CHAT_MCP_INSTRUCTIONS, registerChatTools } from "chat-sdk-mcp";

const handler = createMcpHandler(
  (server) => {
    registerChatTools(server, { chat: bot });
  },
  { instructions: CHAT_MCP_INSTRUCTIONS },
);

export { handler as GET, handler as POST };
```

## Configuration

`createChatMcpServer`, `registerChatTools` and `createChatMcpHandler` take the same options:

| Option             | Default        | Description                                                                                                                              |
| ------------------ | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `chat`             | –              | The `Chat` instance whose adapters the tools reach                                                                                       |
| `bots`             | –              | Several `Chat` instances by id, or a `BotSource`, in place of `chat`. Every tool then takes a `bot`, and `list_bots` names them          |
| `botDescription`   | –              | How the `bot` input is described to agents, when your bots are, say, channels                                                            |
| `preset`           | every tool     | Chat SDK's `reader`, `messenger` or `moderator`, or several                                                                              |
| `scope`            | –              | Confine the tools to one thread or channel id, as in Chat SDK                                                                            |
| `strictScope`      | `false`        | Confine a thread scope to that thread alone                                                                                              |
| `authorize`        | –              | Runs before every tool and every resource read, and throws to refuse the call                                                            |
| `maxInlineBytes`   | 3 MiB          | The largest image or text file the media tools return inline, which base64 keeps under Claude's 5 MB image limit; `0` returns links only |
| `maxDownloadBytes` | 20 MiB         | The largest attachment or avatar the media tools download                                                                                |
| `fetch`            | global `fetch` | What the media tools download URLs with, such as one that refuses private addresses                                                      |
| `structuredMedia`  | `false`        | Also put the media's base64 `data` in `structuredContent`, for a host that keeps only that                                               |

### Without code

The CLI, and `loadConfig` from `chat-sdk-mcp/config`, build the `Chat` from one of these:

- **`CHAT_MCP_ADAPTERS`**: catalog slugs such as `slack,telegram`, each built with its own variables, and `CHAT_MCP_STATE` for the state adapter (memory by default).
- **`CHAT_MCP_CONFIG`**: a JSON file, inline JSON, or a module that exports your bot as `default` or `bot`, such as `./lib/bot.ts`.

The JSON form is `new Chat({ adapters, state, userName, logger })` with each adapter replaced by an entry. An entry is a catalog slug, the key by default, or a package and its factory, and `config` is the factory's argument. `${VAR}` and `${VAR:-default}` read the environment, so secrets stay out of the file:

```json
{
  "adapters": {
    "slack": {},
    "telegram": { "config": { "mode": "webhook" } },
    "whatsapp": {
      "packageName": "chat-adapter-wwebjs",
      "factoryExport": "createWWebJSAdapter",
      "config": { "adapterName": "whatsapp" }
    }
  },
  "state": { "slug": "redis", "config": { "url": "${REDIS_URL}" } }
}
```

For several bots, put one such object per id under `bots`: `{ "bots": { "sales": { … }, "support": { … } } }`.

```typescript
import { createChatMcpServer } from "chat-sdk-mcp";
import { loadConfig } from "chat-sdk-mcp/config";

const server = createChatMcpServer(await loadConfig("./chat-sdk-mcp.json"));
```

## Environment variables

| Variable                      | Default        | Description                                                                      |
| ----------------------------- | -------------- | -------------------------------------------------------------------------------- |
| `CHAT_MCP_ADAPTERS`           | –              | Catalog slugs of the adapters to build, comma-separated                          |
| `CHAT_MCP_STATE`              | `memory`       | Catalog slug of the state adapter, with `CHAT_MCP_ADAPTERS`                      |
| `CHAT_MCP_CONFIG`             | –              | JSON file, inline JSON, or a module exporting your bot                           |
| `BOT_USERNAME`                | `chat-sdk-mcp` | The bot's `userName` when the config sets none                                   |
| `CHAT_MCP_PRESET`             | every tool     | `reader`, `messenger` or `moderator`, comma-separated                            |
| `CHAT_MCP_HOST`               | `127.0.0.1`    | `chat-sdk-mcp http`: the address to listen on                                    |
| `CHAT_MCP_PORT`               | `3000`         | `chat-sdk-mcp http`: the port; the endpoint is `/mcp`                            |
| `CHAT_MCP_AUTH_TOKEN`         | –              | `chat-sdk-mcp http`: the bearer token, required off this machine, 16+ characters |
| `CHAT_MCP_MAX_INLINE_BYTES`   | 3 MiB          | `maxInlineBytes`                                                                 |
| `CHAT_MCP_MAX_DOWNLOAD_BYTES` | 20 MiB         | `maxDownloadBytes`                                                               |

`chat-sdk-mcp` serves stdio, and `chat-sdk-mcp http` serves Streamable HTTP.

## Tools

Most tools are Chat SDK's own, from `chat/ai`, with the same inputs and behavior. chat-sdk-mcp adds what its toolset leaves out. Thread ids (`slack:C123:1700000000.000100`) and channel ids (`slack:C123`) are full Chat SDK ids.

| Tool                         | What it does                                                          | Annotations |
| ---------------------------- | --------------------------------------------------------------------- | ----------- |
| `list_adapters`              | Each adapter, with the tools that work on it                          | read-only   |
| `list_bots`                  | The bot ids, with several bots                                        | read-only   |
| `fetch_messages`             | A thread's messages, paged                                            | read-only   |
| `fetch_channel_messages`     | A channel's top-level messages, paged                                 | read-only   |
| `fetch_message`              | One message by id                                                     | read-only   |
| `fetch_thread`               | A thread's channel and whether it is a DM                             | read-only   |
| `fetch_subject`              | The issue, pull request or page a thread's comments are on            | read-only   |
| `list_threads`               | A channel's threads, paged                                            | read-only   |
| `list_threads_with_messages` | A channel's threads with their latest messages, paged                 | read-only   |
| `get_thread_participants`    | The people in a thread, bots left out                                 | read-only   |
| `get_channel_info`           | A channel's name, member count and visibility                         | read-only   |
| `get_user`                   | A user's profile, `null` when unknown                                 | read-only   |
| `download_attachment`        | A message's attachment, by its position                               | read-only   |
| `get_user_avatar`            | A user's profile picture, `null` when none                            | read-only   |
| `post_message`               | Post in a thread, or reply to a message in it with `replyToMessageId` |             |
| `post_channel_message`       | Post at the top of a channel                                          |             |
| `send_direct_message`        | DM a user                                                             |             |
| `open_dm`                    | The DM thread with a user, to read or post                            | idempotent  |
| `start_typing`               | Show the typing indicator                                             | idempotent  |
| `mark_as_read`               | Mark a message as read                                                | idempotent  |
| `add_reaction`               | React to a message                                                    | idempotent  |
| `edit_message`               | Edit the bot's message                                                | destructive |
| `delete_message`             | Delete a message                                                      | destructive |
| `remove_reaction`            | Remove a reaction                                                     | destructive |

`get_user`, `get_user_avatar`, `send_direct_message` and `open_dm` take an `adapter` when Chat SDK cannot tell it from the user id, as with WhatsApp numbers. Chat SDK's thread subscriptions are left out, since they change how a live bot answers.

`list_adapters` lists, for each adapter, the tools it implements, and for adapters built from the catalog also leaves out what the catalog says it lacks. Under `partial` it names, by the catalog's words, what limits a tool there, such as `{ "fetch_messages": "Cached" }` on Telegram. A tool removed or disabled through its handle is left out too, and a renamed one is listed by its new name. A tool an adapter cannot do fails with a message that says so.

### Media

`download_attachment` downloads with the adapter's own credentials, such as Slack's private files, or from the attachment's public `url` when the adapter gives no download. `get_user_avatar` downloads the profile picture's public URL. A URL is downloaded with `fetch`, so pass one that refuses private addresses where the server can reach them; an adapter's own download goes through its client, and the CLI downloads with the global `fetch`. Media over `maxDownloadBytes` is refused. Both return the media's `uri`, `name`, `type`, `mimeType` and `size`, and:

- an image whose bytes are PNG, JPEG, GIF or WebP as an `image` block, or a text file as an embedded `resource`, when it is no larger than `maxInlineBytes`, so the model sees it;
- a `resource_link` to it, always: the avatar's own URL, or `chat://attachments/{threadId}/{messageId}/{index}` (`chat://attachments/{bot}/…` with several bots), which `registerChatResources` serves on `resources/read`, running `authorize` and the scope as a `download_attachment` call does.

A host that keeps its own media replaces either tool's callback with `update({ callback })` and returns `mediaResult(key, uri, media, settings)`, the result these tools give, and serves its links with `mediaContents(uri, media)`.

## Results and errors

A result is the tool's output as `structuredContent` and the same JSON as text. A result that can be null comes under its key, such as `{ "user": null }`. An error, from Chat SDK, the platform or chat-sdk-mcp, is a tool error carrying its message, such as `Rate limited by slack, retry after 30s`. Nothing wraps either, so a host that wants its own envelope can wrap the tools with their handles. chat-sdk-mcp's own errors are Chat SDK's, with a `code`: `NotImplementedError` for a tool an adapter cannot do, a `ChatError` with `NOT_FOUND` for an unknown bot, or a missing message or attachment, with `ADAPTER_NOT_FOUND` for an unknown adapter, as Chat SDK's own, and with `DOWNLOAD_FAILED` for media too large or not downloaded, naming only the URL's host.

## Limits

- **Adapters are fixed when the `Chat` is built.** Change the configuration and restart to add one.
- **chat-sdk-mcp next to a live bot**: reading cached history, as WhatsApp and Telegram keep it, needs the bot's own state adapter. Telegram in polling mode allows a single consumer, so set `"mode": "webhook"` for chat-sdk-mcp when the bot already polls.
- **No credentials go through tools.** They stay in the environment or the config.

## License

MIT
