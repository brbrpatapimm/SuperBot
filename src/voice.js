import { VoiceConnectionStatus as Status, joinVoiceChannel, entersState } from '@discordjs/voice';

export async function connectVoice(queue, channel) {
  if (queue.destroyed || (queue.voiceChannelId && queue.voiceChannelId !== channel.id)) {
    throw Error('The session changed. Try again.');
  }
  if (queue.connection) {
    await entersState(queue.connection, Status.Ready, 15000);
    return;
  }
  queue.voiceChannelId = channel.id;
  const startedAt = Date.now();
  try {
    const connection = joinVoiceChannel({
      channelId: channel.id, guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: true, selfMute: false, daveEncryption: true
    });
    queue.connection = connection;
    let reconnecting = false;
    const reconnect = async () => {
      if (queue.destroyed || reconnecting) return;
      reconnecting = true;
      try {
        for (let i = 0; i < 3 && !queue.destroyed; i++) {
          try {
            if (i && connection.state.status === Status.Disconnected) connection.rejoin();
            await entersState(connection, Status.Ready, 5000);
            return;
          } catch { /* Try again while the queue owns this connection. */ }
        }
        if (!queue.destroyed) {
          console.warn(`[voice] ${queue.guildId} reconnect failed after 3 attempts, destroying`);
          queue.destroy(true);
        }
      } finally {
        reconnecting = false;
      }
    };
    connection.on('error', err => {
      console.warn('[voice]', queue.guildId, err.code ?? err.name);
      void reconnect();
    });
    connection.on(Status.Disconnected, reconnect);
    connection.on(Status.Destroyed, () => queue.destroy(true));
    connection.subscribe(queue.player);
    await entersState(connection, Status.Ready, 15000);
    console.log(`[voice] ${queue.guildId} connected=${Date.now() - startedAt}ms`);
  } catch (err) {
    const status = queue.connection?.state?.status ?? 'none';
    const detail = err?.code ?? err?.message ?? err?.name ?? 'unknown';
    console.warn(`[voice] ${queue.guildId} connect failed in ${Date.now() - startedAt}ms (status=${status}): ${String(detail).slice(0, 200)}`);
    queue.destroy(true, { cancelJobs: false });
    throw Error('Could not join voice. Check the Connect and Speak permissions.');
  }
}
