import { randomUUID } from "node:crypto";
import { createInterface, type Interface } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import type { Address, Channel, Delivery, Incoming } from "./channel.js";

export class MockChannel implements Channel {
  readonly installation = "mock-stdio";
  readonly capabilities = { buttons: false, replies: false };
  private input?: Interface;

  async start(accept: (message: Incoming) => void) {
    this.input = createInterface({ input: process.stdin });
    this.input.on("line", (text) => {
      accept({
        address: { tenant: "local", conversation: "stdio", sender: "owner" },
        messageId: randomUUID(),
        text,
      });
    });
  }
  stop() {
    this.input?.close();
  }
  async send(_to: Address, message: Delivery) {
    console.log(stripVTControlCharacters(message.text));
    return {};
  }
}
