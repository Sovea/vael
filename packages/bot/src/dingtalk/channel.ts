import WebSocket from "ws";
import { type Address, type Channel, type Delivery, digest, type Incoming } from "../channel.js";
import { DingTalkApi } from "./api.js";
import { type DingTalkOptions, destination, GroupId, handleFrame } from "./protocol.js";

export type { DingTalkOptions } from "./protocol.js";

export class DingTalkChannel implements Channel {
  readonly installation: string;
  readonly capabilities: { buttons: boolean; replies: false; maxTextBytes: number };
  private readonly api: DingTalkApi;
  private socket?: WebSocket;
  private retry?: NodeJS.Timeout;
  private stopped = false;
  private failures = 0;

  constructor(private readonly options: DingTalkOptions) {
    const { clientId, corpId, staffId, clientSecret, cardTemplate } = options;
    if ([clientId, corpId, staffId, clientSecret].some((field) => !field.trim()))
      throw new Error("Missing DingTalk credentials or owner.");
    if (options.groupIds?.some((id) => !GroupId.safeParse(id).success))
      throw new Error("Use exact DingTalk conversation IDs from @bot /group-id.");
    // Changes to the allowlist must preserve the owner's existing direct task bindings.
    this.installation = digest("dingtalk", clientId, corpId, staffId);
    this.capabilities = { buttons: Boolean(cardTemplate), replies: false, maxTextBytes: 3500 };
    this.api = new DingTalkApi(options);
  }

  async start(accept: (message: Incoming) => void) {
    await this.connect(accept);
  }

  private reconnect(accept: (message: Incoming) => void) {
    if (this.stopped) return;
    this.options.warn?.("DingTalk Stream disconnected. Requesting a new connection ticket.");
    const delay = Math.min(60000, 1000 * 2 ** this.failures++);
    this.retry = setTimeout(() => void this.connect(accept), delay);
  }

  private async connect(accept: (message: Incoming) => void) {
    try {
      const url = await this.api.streamUrl();
      if (this.stopped) return;
      const socket = new WebSocket(url, { handshakeTimeout: 15000, maxPayload: 1024 * 1024 });
      this.socket = socket;
      let alive = true;
      const watchdog = setInterval(() => {
        if (socket.readyState !== WebSocket.OPEN) return;
        if (!alive) return socket.terminate();
        alive = false;
        socket.ping();
      }, 30000);
      socket.on("open", () => {
        this.failures = 0;
      });
      socket.on("pong", () => {
        alive = true;
      });
      socket.on("message", (raw) => {
        if (this.stopped) return;
        alive = true;
        try {
          const ack = handleFrame(this.options, raw.toString(), accept, (id, session) =>
            this.api.rememberSession(id, session),
          );
          if (ack === "disconnect") socket.close();
          else if (ack) socket.send(ack);
        } catch {
          this.options.warn?.("Stream callback was not acknowledged. Check gateway storage.");
          socket.terminate();
        }
      });
      socket.on("error", () => socket.terminate());
      socket.on("close", () => {
        clearInterval(watchdog);
        this.socket = undefined;
        this.reconnect(accept);
      });
    } catch {
      this.reconnect(accept);
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retry);
    this.socket?.terminate();
  }

  allows(to: Address) {
    return destination(this.options, to) !== undefined;
  }

  async send(to: Address, message: Delivery) {
    const target = destination(this.options, to);
    if (!target) throw new Error("Recipient outside this installation.");
    if (target.kind === "group") await this.api.sendGroup(target.id, message.text);
    else await this.api.sendDirect(message);
    return {};
  }

  download(reference: string) {
    return this.api.download(reference);
  }
}
