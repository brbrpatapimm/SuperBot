import test from "node:test";
import assert from "node:assert/strict";
import { ComponentType, MessageFlags } from "discord.js";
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

test("commands include /help, /afk and optional /queue song (12 total)", () => {
  const names = commandDefinitions.map((c) => c.name);
  assert.equal(names.length, 12);
  const afk = commandDefinitions.find(c => c.name === 'afk');
  assert.equal(afk.options[0].name, 'enabled');
  assert.equal(afk.options[0].type, 5);
  assert.equal(afk.options[0].required, false);
  assert.ok(names.includes("help"));
  const queueCmd = commandDefinitions.find((c) => c.name === "queue");
  assert.equal(queueCmd.options[0].name, "song");
  assert.equal(queueCmd.options[0].required, false);
});

test("progress bar and loop cycle handle normal and live values", () => {
  assert.equal(nextLoopMode("off"), "track");
  assert.equal(nextLoopMode("track"), "queue");
  assert.equal(nextLoopMode("queue"), "off");
  assert.match(buildProgressBar(0, 0), /LIVE/);
  assert.equal(buildProgressBar(60, 120, 10), "`━━━━━●────`");
  assert.equal(buildProgressBar(999, 120, 10), "`━━━━━━━━━●`");
});

test("now playing payload renders Components V2 Stealth Container with track artwork and collapsible drawer", () => {
  const queue = {
    current: {
      title: "Kids",
      artist: "Hindia",
      source: "spotify",
      displayUrl: "https://open.spotify.com/track/123",
      durationSec: 181,
      requestedBy: "user",
      requestedByAvatar: "https://cdn.discordapp.com/avatars/123/abc.png",
      thumbnail: "https://example.com/art.jpg",
    },
    tracks: [
      {
        title: "Next Song",
        artist: "Artist One",
        displayUrl: "https://youtu.be/next1",
        durationSec: 200,
        thumbnail: "https://example.com/next1.jpg",
      },
      { title: "Third Song", durationSec: 185 },
      { title: "Fourth Song", durationSec: 210 },
      { title: "Fifth Song", durationSec: 150 },
    ],
    volume: 65,
    loopMode: "track",
    paused: false,
    position: 45,
    advancedExpanded: false,
  };

  const collapsed = buildNowPlayingPayload(queue, {
    state: "playing",
    bannerUrl: "https://example.com/banner.gif",
  });
  assert.equal(collapsed.embeds, undefined);
  assert.equal(collapsed.flags, MessageFlags.IsComponentsV2);
  assert.equal(collapsed.components.length, 1);

  const json = collapsed.components[0].toJSON();
  assert.equal(json.type, ComponentType.Container);
  assert.equal(json.accent_color, 0x1db954);

  const gallery = json.components.find((c) => c.type === ComponentType.MediaGallery);
  assert.equal(gallery.items[0].media.url, "https://example.com/banner.gif");

  const sections = json.components.filter((c) => c.type === ComponentType.Section);
  assert.equal(sections.length, 2);
  const section = sections[0];
  assert.equal(section.accessory.type, ComponentType.Thumbnail);
  assert.equal(section.accessory.media.url, "https://example.com/art.jpg");
  assert.equal(section.accessory.description, "Kids — Hindia");
  assert.match(section.components[0].content, /NOW PLAYING · Spotify · LOOP: TRACK/);
  assert.match(section.components[0].content, /Kids/);

  // Mini Queue Preview (#1-#3) shows cover for #1 and previews next 2 tracks with overflow count.
  const queueSection = sections[1];
  assert.equal(queueSection.accessory.type, ComponentType.Thumbnail);
  assert.equal(queueSection.accessory.media.url, "https://example.com/next1.jpg");
  const previewContent = queueSection.components[0].content;
  assert.match(previewContent, /UP NEXT · 4 IN QUEUE \(\+1 more\)/);
  assert.match(previewContent, /#1.*Next Song.*Artist One.*3:20/);
  assert.match(previewContent, /#2.*Third Song.*3:05/);
  assert.match(previewContent, /#3.*Fourth Song.*3:30/);
  assert.doesNotMatch(previewContent, /Fifth Song/);

  // Missing track thumbnail omits the artwork accessory instead of falling back to requester avatar.
  const noArtJson = buildNowPlayingPayload(
    { ...queue, current: { ...queue.current, thumbnail: null }, tracks: [] },
    { state: "playing", bannerUrl: "https://example.com/banner.gif" }
  ).components[0].toJSON();
  assert.equal(noArtJson.components.filter((c) => c.type === ComponentType.Section).length, 0);

  // Empty queue omits the Mini Queue Preview section.
  const emptyQueueJson = buildNowPlayingPayload(
    { ...queue, tracks: [] },
    { state: "playing", bannerUrl: "https://example.com/banner.gif" }
  ).components[0].toJSON();
  assert.equal(emptyQueueJson.components.filter((c) => c.type === ComponentType.Section).length, 1);

  const collapsedRows = json.components.filter((c) => c.type === ComponentType.ActionRow);
  assert.equal(collapsedRows.length, 1);
  assert.equal(collapsedRows[0].components.length, 5);
  assert.equal(collapsedRows[0].components[0].label, "Pause");
  assert.equal(collapsedRows[0].components[4].custom_id, "sb:adv_toggle");
  assert.equal(collapsedRows[0].components[4].label, "Advanced ▾");
  assert.equal(
    json.components.some((c) => c.type === ComponentType.StringSelect),
    false
  );

  // Expanded drawer shows volume, loop, shuffle, refresh, and link button with unique custom_ids.
  const expanded = buildNowPlayingPayload(
    { ...queue, advancedExpanded: true },
    { state: "playing", bannerUrl: "https://example.com/banner.gif" }
  ).components[0].toJSON();
  const expandedRows = expanded.components.filter((c) => c.type === ComponentType.ActionRow);
  assert.equal(expandedRows.length, 3);
  assert.equal(expandedRows[0].components[4].label, "Advanced ▴");
  const allButtons = expandedRows.flatMap((r) => r.components);
  const customIds = allButtons.filter((b) => b.custom_id).map((b) => b.custom_id);
  assert.equal(new Set(customIds).size, customIds.length);
  assert.ok(customIds.includes("sb:vol_down"));
  assert.ok(customIds.includes("sb:vol_up"));
  assert.ok(customIds.includes("sb:vol_set"));
  assert.ok(customIds.includes("sb:loop"));
  assert.ok(customIds.includes("sb:shuffle"));
  assert.ok(customIds.includes("sb:refresh"));
  assert.equal(expandedRows[2].components[1].url, "https://open.spotify.com/track/123");
  assert.equal(expandedRows[1].components[4].disabled, false);

  // Stopped state collapses drawer and disables all transport buttons.
  const stopped = buildNowPlayingPayload(
    { ...queue, advancedExpanded: true },
    { state: "stopped", bannerUrl: "https://example.com/banner.gif" }
  ).components[0].toJSON();
  const stoppedSection = stopped.components.find((c) => c.type === ComponentType.Section);
  assert.equal(stopped.components.filter((c) => c.type === ComponentType.Section).length, 1);
  assert.match(stoppedSection.components[0].content, /STOPPED · Spotify/);
  const stoppedRows = stopped.components.filter((c) => c.type === ComponentType.ActionRow);
  assert.equal(stoppedRows.length, 1);
  for (const btn of stoppedRows[0].components) {
    assert.equal(btn.disabled, true);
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

  // Toggle Advanced Settings drawer without needing voice channel mutation rights.
  assert.equal(q.advancedExpanded, false);
  const advBtn = makeInteraction({
    isButton: () => true,
    customId: "sb:adv_toggle",
    member: { voice: { channel: null, channelId: null } },
  });
  await handleComponentInteraction(advBtn, manager);
  assert.equal(q.advancedExpanded, true);
  assert.equal(advBtn.calls.updates.length, 1);
  assert.equal(advBtn.calls.updates[0].flags, MessageFlags.IsComponentsV2);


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

    // Queue button returns queue embed + clickable /queue command mention.
  const queueBtn = makeInteraction({
    isButton: () => true,
    customId: "sb:queue",
    client: {
      application: {
        commands: {
          cache: [{ id: "1234567890", name: "queue" }],
        },
      },
    },
  });
  await handleComponentInteraction(queueBtn, manager);
  assert.equal(queueBtn.calls.replies.length, 1);
  assert.match(queueBtn.calls.replies[0].content, /<\/queue:1234567890>/);
  assert.equal(queueBtn.calls.replies[0].embeds.length, 1);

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