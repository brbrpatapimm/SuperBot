export async function handleAfk(interaction, music) {
  const id = interaction.guildId;
  const channel = interaction.member?.voice?.channel;
  if (!channel) throw Error('Join a voice channel before using /afk.');
  const enabled = interaction.options.getBoolean('enabled') ?? true;
  const valid = () => interaction.member?.voice?.channelId === channel.id;
  const job = music.reserve(id, channel.id);
  let message;
  try {
    await interaction.deferReply();
    if (enabled) {
      const queue = await music.attach(job, channel, interaction.channel, valid, { afk: true });
      message = `AFK on in <#${channel.id}> until restart. /stop clears music but keeps me here. Use /afk enabled:false to turn it off.`;
      if (queue.paused) message += ' Use /resume to continue the paused track.';
    } else {
      await job.wait();
      job.signal.throwIfAborted();
      const queue = music.get(id);
      if (!valid() || (queue && queue.voiceChannelId !== channel.id)) {
        throw Error('The voice channel changed. Try again.');
      }
      if (!queue?.afk) {
        message = 'AFK is already off.';
      } else {
        queue.afk = false;
        if (queue.current || queue.tracks.length) {
          queue.persist();
          message = 'AFK off. Your queue is unchanged. Use /stop to clear it and leave voice.';
        } else {
          // A later /play reservation must still be able to join.
          queue.destroy(true, { cancelJobs: false });
          message = 'AFK off. Left the voice channel.';
        }
      }
    }
  } finally {
    job.release();
  }
  await interaction.editReply(message);
}