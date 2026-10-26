import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChannelOutboundAdapter } from "../../channels/plugins/types.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { createReplyToModeFilterForChannel } from "./reply-threading.js";

// The channel used to be a bundled one; after the neutral-adapter rename it is an
// extension plugin, so its channel id only resolves while a registry carries it. The
// earlier cases here asserted the id without that registry and therefore tested nothing
// about the external channel (2026-10-26).
const externalOutbound: ChannelOutboundAdapter = {
  deliveryMode: "direct",
  sendText: async () => ({ channel: "external", messageId: "m1" }),
  sendMedia: async () => ({ channel: "external", messageId: "m1" }),
};

const externalRegistry = createTestRegistry([
  {
    pluginId: "external",
    source: "test",
    plugin: createOutboundTestPlugin({
      id: "external",
      outbound: externalOutbound,
      label: "External",
    }),
  },
]);

describe("createReplyToModeFilterForChannel", () => {
  beforeEach(() => {
    setActivePluginRegistry(externalRegistry);
  });

  afterEach(() => {
    setActivePluginRegistry(createTestRegistry());
  });

  it("keeps explicit reply tag payloads for external when mode is off", () => {
    const filter = createReplyToModeFilterForChannel("off", "external");
    const input = { text: "ok", replyToId: "msg-123", replyToTag: true };
    const output = filter(input);

    expect(output.replyToId).toBe("msg-123");
  });

  it("keeps explicit reply tag payloads for the external family chain label", () => {
    const filter = createReplyToModeFilterForChannel("off", "external:dm:ou_xyz" as never);
    const input = { text: "ok", replyToId: "msg-123", replyToTag: true };
    const output = filter(input);

    expect(output.replyToId).toBe("msg-123");
  });

  it("strips explicit reply payloads for unknown channels when mode is off", () => {
    const filter = createReplyToModeFilterForChannel("off", "random-unknown-channel");
    const input = { text: "ok", replyToId: "msg-123", replyToTag: true };
    const output = filter(input);

    expect(output.replyToId).toBeUndefined();
  });
});
