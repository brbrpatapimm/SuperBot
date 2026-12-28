import { MessageFlags, PermissionsBitField } from "discord.js";
import { formatDuration } from "./player.js";
import { queuePage } from "./queue-page.js";
import {
  buildHelpPayload,
  buildNowPlayingPayload,
  buildQueueComponents,
  buildVolumeModal,
  clipText,
  nextLoopMode,
} from "./ui.js";

function replyEphemeral(interaction, content) {
  if (interaction.deferred || interaction.replied) {
    return interaction.followUp({ content, flags: MessageFlags.Ephemeral });
  }
  return interaction.reply({ content, flags: MessageFlags.Ephemeral });
}

function checkSameVoiceChannel(interaction, queue) {
  const memberChannel = interaction.member?.voice?.channel;
  if (!memberChannel) {
    return "Join a voice channel first.";
  }
  if (queue?.voiceChannelId && memberChannel.id !== queue.voiceChannelId) {
    return "Join the same voice channel as the bot.";
  }
  return null;
}

function clampPage(queue, rawPage) {
  const pages = Math.max(1, Math.ceil((queue?.tracks?.length ?? 0) / 10));
  const parsed = Number.parseInt(rawPage, 10);
  if (!Number.isInteger(parsed)) return 1;
  return Math.max(1, Math.min(parsed, pages));
}

function formatQueueCommandMention(interaction) {
  const guildCmd = interaction.guild?.commands?.cache?.find((c) => c.name === "queue");
  const appCmd = interaction.client?.application?.commands?.cache?.find((c) => c.name === "queue");
  const cmdId = guildCmd?.id ?? appCmd?.id;
  return cmdId ? `</queue:${cmdId}>` : "`/queue`";
}

function buildQueueReplyPayload(queue, rawPage, { saved = false, content } = {}) {
  const page = clampPage(queue, rawPage);
  const embed = queuePage(queue, page, formatDuration);
  if (saved) embed.title += " · Saved";
  const payload = {
    embeds: [embed],
    components: buildQueueComponents(queue, page, { saved }),
  };
  if (content) payload.content = content;
  return payload;
}

function buildRetiredPayload(queue, state) {
  return buildNowPlayingPayload(queue ?? { tracks: [], volume: 50, loopMode: "off" }, {
    state,
    formatDuration,
    trackOverride: queue?.current ?? queue?.lastTrack,
    includeBannerFile: false,
  });
}

function parseButtonId(customId) {
  const parts = String(customId ?? "").split(":");
  if (parts[0] !== "sb") return { action: "", arg: null };
  return { action: parts[1] ?? "", arg: parts[2] ?? null };
}

export async function handleComponentInteraction(interaction, music) {
  if (!interaction.guildId || music.closing) return false;
  if (
    !interaction.isButton() &&
    !interaction.isStringSelectMenu() &&
    !interaction.isModalSubmit()
  ) {
    return false;
  }

  const customId = interaction.customId ?? "";
  if (!customId.startsWith("sb:")) return false;

  const id = interaction.guildId;
  const queue = music.get(id);

  try {
    if (interaction.isStringSelectMenu() && customId === "sb:help_cat") {
      await interaction.update(buildHelpPayload(interaction.values?.[0]));
      return true;
    }

    if (interaction.isModalSubmit() && customId === "sb:vol_modal") {
      if (!queue?.current) {
        await replyEphemeral(interaction, "The bot is not playing right now.");
        return true;
      }
      const err = checkSameVoiceChannel(interaction, queue);
      if (err) {
        await replyEphemeral(interaction, err);
        return true;
      }
      const raw = interaction.fields.getTextInputValue("level").trim();
      const parsed = Number.parseInt(raw, 10);
      if (!/^\d{1,3}$/.test(raw) || !Number.isInteger(parsed) || parsed < 1 || parsed > 150) {
        await replyEphemeral(interaction, "Enter a whole number from **1** to **150**.");
        return true;
      }
      const applied = queue.setVolume(parsed);
      const note =
        queue.activeResource && !queue.activeResource.volume ? " (applies on the next track)" : "";
      await replyEphemeral(interaction, `Volume set to **${applied}%**${note}.`);
      return true;
    }

    if (!interaction.isButton()) return false;
    const { action, arg } = parseButtonId(customId);

    if (action === "qs" || action === "qs_prev" || action === "qs_next" || action === "qs_refresh") {
      const state = music.saved.get(id);
      if (!state) {
        await interaction.update({ content: "Saved session is no longer available.", embeds: [], components: [] });
        return true;
      }
      await interaction.update(buildQueueReplyPayload(state, arg, { saved: true }));
      return true;
    }

    if (action === "q" || action === "q_prev" || action === "q_next" || action === "q_refresh") {
      if (!queue || (!queue.current && queue.tracks.length === 0)) {
        const saved = music.saved.get(id);
        if (saved) {
          await interaction.update(buildQueueReplyPayload(saved, arg, { saved: true }));
          return true;
        }
        await interaction.update({ content: "The queue is empty.", embeds: [], components: [] });
        return true;
      }
      await interaction.update(buildQueueReplyPayload(queue, arg));
      return true;
    }

    if (action === "q_shuffle") {
      if (!queue || queue.tracks.length < 2) {
        await replyEphemeral(interaction, "Need at least 2 queued tracks to shuffle.");
        return true;
      }
      const err = checkSameVoiceChannel(interaction, queue);
      if (err) {
        await replyEphemeral(interaction, err);
        return true;
      }
      queue.shuffle();
      await interaction.update(buildQueueReplyPayload(queue, arg));
      return true;
    }

    if (action === "queue") {
      const hint = `Tambah lagu: ${formatQueueCommandMention(interaction)}`;
      if (queue && (queue.current || queue.tracks.length > 0)) {
        await interaction.reply({
          ...buildQueueReplyPayload(queue, 1, { content: hint }),
          flags: MessageFlags.Ephemeral,
        });
        return true;
      }
      const saved = music.saved.get(id);
      if (saved) {
        await interaction.reply({
          ...buildQueueReplyPayload(saved, 1, { saved: true, content: hint }),
          flags: MessageFlags.Ephemeral,
        });
        return true;
      }
      await replyEphemeral(interaction, `The queue is empty. ${hint}`);
      return true;
    }

    if (!queue?.current) {
      if (interaction.message?.id && queue?.lastTrack) {
        await interaction.update(buildRetiredPayload(queue, "ended"));
      } else {
        await replyEphemeral(interaction, "Nothing is currently playing.");
      }
      return true;
    }

    if (action === "refresh") {
      await interaction.update(
        buildNowPlayingPayload(queue, {
          state: queue.panelState(),
          formatDuration,
          includeBannerFile: false,
        })
      );
      return true;
    }

    if (action === "adv_toggle") {
      queue.advancedExpanded = !queue.advancedExpanded;
      await interaction.update(
        buildNowPlayingPayload(queue, {
          state: queue.panelState(),
          formatDuration,
          includeBannerFile: false,
        })
      );
      return true;
    }

    const voiceErr =
      action === "stop" ? null : checkSameVoiceChannel(interaction, queue);
    if (voiceErr) {
      await replyEphemeral(interaction, voiceErr);
      return true;
    }

    switch (action) {
      case "toggle": {
        if (queue.paused) {
          if (!queue.resume()) {
            await replyEphemeral(interaction, "The track is not paused.");
            return true;
          }
        } else if (!queue.pause()) {
          await replyEphemeral(interaction, "The track is not ready yet.");
          return true;
        }
        await interaction.update(
          buildNowPlayingPayload(queue, {
            state: queue.panelState(),
            formatDuration,
            includeBannerFile: false,
          })
        );
        return true;
      }

      case "skip": {
        const skippedTitle = clipText(queue.current.title, 180);
        if (!queue.skip()) {
          await replyEphemeral(interaction, "Nothing to skip.");
          return true;
        }
        await replyEphemeral(interaction, `Skipped **${skippedTitle}**.`);
        return true;
      }

      case "loop": {
        queue.setLoopMode(nextLoopMode(queue.loopMode));
        await interaction.update(
          buildNowPlayingPayload(queue, {
            state: queue.panelState(),
            formatDuration,
            includeBannerFile: false,
          })
        );
        return true;
      }

      case "shuffle": {
        if (queue.tracks.length < 2) {
          await replyEphemeral(interaction, "Need at least 2 queued tracks to shuffle.");
          return true;
        }
        queue.shuffle();
        await interaction.update(
          buildNowPlayingPayload(queue, {
            state: queue.panelState(),
            formatDuration,
            includeBannerFile: false,
          })
        );
        return true;
      }

      case "vol_down":
      case "vol_up": {
        const delta = action === "vol_up" ? 15 : -15;
        const applied = queue.setVolume(queue.volume + delta);
        await interaction.update(
          buildNowPlayingPayload(queue, {
            state: queue.panelState(),
            formatDuration,
            includeBannerFile: false,
          })
        );
        if (queue.activeResource && !queue.activeResource.volume) {
          await replyEphemeral(interaction, `Volume set to **${applied}%** (applies on the next track).`);
        }
        return true;
      }

      case "vol_set": {
        await interaction.showModal(buildVolumeModal(queue.volume));
        return true;
      }

      case "stop": {
        const target = music.channel(id);
        const admin = interaction.memberPermissions?.has(PermissionsBitField.Flags.ManageGuild);
        if (interaction.member?.voice?.channelId !== target && !(!queue && admin)) {
          await replyEphemeral(interaction, "Join the voice channel for this session first.");
          return true;
        }
        queue.advancedExpanded = false;
        const stoppedPayload = buildNowPlayingPayload(queue, {
          state: "stopped",
          formatDuration,
          trackOverride: queue.current,
          includeBannerFile: false,
        });
        queue.nowPlayingMessage = null;
        queue.clearPanelTimer();
        await interaction.update(stoppedPayload);
        await music.stop(id);
        return true;
      }

      default:
        return false;
    }
  } catch (err) {
    console.error(`[ui:${customId}]`, err?.message ?? err);
    const msg = err instanceof Error ? err.message.slice(0, 1800) : "An unexpected error occurred.";
    await replyEphemeral(interaction, msg).catch(() => {});
    return true;
  }
}