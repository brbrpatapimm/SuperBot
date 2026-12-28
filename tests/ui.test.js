import test from "node:test";
import assert from "node:assert/strict";
import { commandDefinitions } from "../src/commands.js";
import {
  buildHelpPayload,
  buildNowPlayingPayload,
  buildProgressBar,
  buildQueueComponents,
  buildVolumeModal,
  nextLoopMode,
} from "../src/ui.js";
import { handleComponentInteraction } from "../src/interactions.js";
import { MusicManager } from "../src/manager.js";
import { GuildQueue } from "../src/player.js";
import { SessionStore } from "../src/sessions.js";

test("commands include /help (11 total)", () => {
  const names = commandDefinitions.map((c) => c.name);
  assert.equal(names.length, 11);
  assert.ok(names.includes("help"));
});

test("progress bar and loop cycle handle normal and live values", () => {
  assert.equal(nextLoopMode("off"), "track");
  assert.equal(nextLoopMode("track"), "queue");
  assert.equal(nextLoopMode("queue"), "off");
  assert.match(buildProgressBar(0, 0), /LIVE/);
  assert.equal(buildProgressBar(60, 120, 10), "`━━━━━●────`");
  assert.equal(buildProgressBar(999, 120, 10), "`━━━━━━━━━●`");
});

test("now playing payload renders interactive controls and disables when stopped", () => {
  const queue = {
    current: {
      title: "Kids",
      artist: "Hindia",
      source: "spotify",
      displayUrl: "https://open.spotify.com/track/123",
      durationSec: 181,
      requestedBy: "user",
      thumbnail: "https://example.com/art.jpg",
    },
    tracks: [{ title: "Next Song", durationSec: 200 }],
    volume: 65,
    loopMode: "track",
    paused: false,
    position: 45,
  };

  const playing = buildNowPlayingPayload(queue, { state: "playing" });
  const embed = playing.embeds[0].toJSON();
  assert.equal(embed.color, 0x1db954);
  assert.equal(embed.author.name, "NOW PLAYING · Spotify · LOOP: TRACK");
  assert.equal(embed.title, "Kids");
  assert.match(embed.description, /Up next: Next Song/);
  assert.equal(playing.components.length, 2);
  assert.equal(playing.components[0].toJSON().components.length, 5);
  assert.equal(playing.components[1].toJSON().components.length, 5);
  assert.equal(playing.components[0].toJSON().components[0].label, "Pause");
  assert.equal(playing.components[0].toJSON().components[3].disabled, true);

  const stopped = buildNowPlayingPayload(queue, { state: "stopped" });
  assert.equal(stopped.embeds[0].toJSON().author.name, "STOPPED · Spotify");
  for (const row of stopped.components) {
    for (const btn of row.toJSON().components) {
      assert.equal(btn.disabled, true);
    }
  }
});

test("help payload switches categories via select menu", () => {
  for (const cat of ["overview", "playback", "queue", "tips"]) {
    const payload = buildHelpPayload(cat);
    assert.equal(payload.embeds.length, 1);
    assert.equal(payload.components.length, 1);
    const opts = payload.components[0].toJSON().components[0].options;
    assert.equal(opts.find((o) => o.value === cat).default, true);
  }
  const modal = buildVolumeModal(72).toJSON();
  assert.equal(modal.custom_id, "sb:vol_modal");
  assert.equal(modal.components[0].components[0].value, "72");
});

test("queue pagination components enable/disable Prev, Next, Shuffle accurately and never duplicate custom_ids", () => {
  for (const saved of [false, true]) {
    const empty = buildQueueComponents({ tracks: [] }, 1, { saved })[0].toJSON().components;
    assert.equal(new Set(empty.map((c) => c.custom_id)).size, empty.length);
    assert.equal(empty[0].disabled, true);
    assert.equal(empty[1].label, "1 / 1");
    assert.equal(empty[2].disabled, true);
    assert.equal(empty[4].disabled, true);
  }

  const q = { tracks: Array.from({ length: 12 }, (_, i) => ({ title: `T${i}` })) };
  const p1 = buildQueueComponents(q, 1)[0].toJSON().components;
  assert.equal(new Set(p1.map((c) => c.custom_id)).size, p1.length);
  assert.equal(p1[0].disabled, true);
  assert.equal(p1[1].label, "1 / 2");
  assert.equal(p1[2].disabled, false);
  assert.equal(p1[4].disabled, false);

  const p2 = buildQueueComponents(q, 2, { saved: true })[0].toJSON().components;
  assert.equal(new Set(p2.map((c) => c.custom_id)).size, p2.length);
  assert.equal(p2[0].disabled, false);
  assert.equal(p2[2].disabled, true);
  assert.equal(p2[4].disabled, true);
});

test("component interactions enforce voice check, cycle loop, help menu, and validate volume modal", async (t) => {
  const store = new SessionStore(":memory:");
  const manager = new MusicManager(store);
  const edited = [];
  const q = new GuildQueue(manager, "g", {
    send: async () => ({ edit: async (p) => { edited.push(p); } }),
  });
  manager.queues.set("g", q);
  q.voiceChannelId = "vc-1";
  q.current = { title: "Song", source: "youtube", durationSec: 120, requestedBy: "tester" };
  q.tracks = [{ title: "Two", durationSec: 100 }, { title: "Three", durationSec: 100 }];
  t.after(() => manager.close());

  const makeInteraction = (overrides) => {
    const calls = { replies: [], updates: [], modals: [] };
    return {
      calls,
      guildId: "g",
      isButton: () => false,
      isStringSelectMenu: () => false,
      isModalSubmit: () => false,
      member: { voice: { channel: { id: "vc-1" }, channelId: "vc-1" } },
      reply: async (p) => calls.replies.push(p),
      update: async (p) => calls.updates.push(p),
      followUp: async (p) => calls.replies.push(p),
      showModal: async (m) => calls.modals.push(m),
      ...overrides,
    };
  };

  // Wrong voice channel rejected on mutating button.
  const wrongVc = makeInteraction({
    isButton: () => true,
    customId: "sb:loop",
    member: { voice: { channel: { id: "vc-other" }, channelId: "vc-other" } },
  });
  await handleComponentInteraction(wrongVc, manager);
  assert.match(wrongVc.calls.replies[0].content, /same voice channel/);
  assert.equal(q.loopMode, "off");

  // Same voice channel cycles loop and updates message.
  const loopBtn = makeInteraction({ isButton: () => true, customId: "sb:loop" });
  await handleComponentInteraction(loopBtn, manager);
  assert.equal(q.loopMode, "track");
  assert.equal(loopBtn.calls.updates.length, 1);

  // Help select menu works without voice channel.
  const helpSel = makeInteraction({
    isStringSelectMenu: () => true,
    customId: "sb:help_cat",
    values: ["tips"],
    member: { voice: { channel: null, channelId: null } },
  });
  await handleComponentInteraction(helpSel, manager);
  assert.match(helpSel.calls.updates[0].embeds[0].toJSON().title, /Controls/);

  // Volume modal rejects out-of-range value and accepts valid value.
  const badVol = makeInteraction({
    isModalSubmit: () => true,
    customId: "sb:vol_modal",
    fields: { getTextInputValue: () => "999" },
  });
  await handleComponentInteraction(badVol, manager);
  assert.match(badVol.calls.replies[0].content, /1.*150/);

  const goodVol = makeInteraction({
    isModalSubmit: () => true,
    customId: "sb:vol_modal",
    fields: { getTextInputValue: () => "80" },
  });
  await handleComponentInteraction(goodVol, manager);
  assert.equal(q.volume, 80);
  assert.match(goodVol.calls.replies[0].content, /80%/);
});