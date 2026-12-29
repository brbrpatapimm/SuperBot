import { VoiceConnectionStatus as Status, joinVoiceChannel, entersState } from '@discordjs/voice';

export function formatVoicePing(connection) {
  const ws = connection?.ping?.ws;
  const udp = connection?.ping?.udp;
  const parts = [];
  if (Number.isFinite(ws) && ws >= 0) parts.push(`ws=${Math.round(ws)}ms`);
  if (Number.isFinite(udp) && udp >= 0) parts.push(`udp=${Math.round(udp)}ms`);
  return parts.join(' ');
}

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
    let everReady = false;
    const reconnect = async () => {
      if (queue.destroyed || reconnecting) return;
      reconnecting = true;
      const recStart = Date.now();
      try {
        for (let i = 0; i < 3 && !queue.destroyed; i++) {
          try {
            if (i && connection.state.status === Status.Disconnected) connection.rejoin();
            await entersState(connection, Status.Ready, 5000);
            const ping = formatVoicePing(connection);
            console.log(`[voice] ${queue.guildId} reconnected attempt=${i + 1} (${Date.now() - recStart}ms)${ping ? ` ${ping}` : ''}`);
            return;
          } catch { /* Try again while the queue owns this connection. */ }
        }
        if (!queue.destroyed) {
          const ping = formatVoicePing(connection);
          console.warn(`[voice] ${queue.guildId} reconnect failed after 3 attempts${ping ? ` ${ping}` : ''}, destroying`);
          queue.destroy(true);
        }
      } finally {
        reconnecting = false;
      }
    };
    connection.on('stateChange', (oldState, newState) => {
      if (oldState.status === newState.status || queue.destroyed) return;
      const leftReady = oldState.status === Status.Ready;
      const dropped = newState.status === Status.Disconnected || newState.status === Status.Destroyed;
      const recovered = everReady && newState.status === Status.Ready;
      if (newState.status === Status.Ready) everReady = true;
      if (leftReady || dropped || recovered) {
        const ping = formatVoicePing(connection);
        console.warn(`[voice] ${queue.guildId} state ${oldState.status}->${newState.status}${ping ? ` ${ping}` : ''}`);
      }
    });
    connection.on('error', err => {
      console.warn('[voice]', queue.guildId, err.code ?? err.name);
      void reconnect();
    });
    connection.on(Status.Disconnected, reconnect);
    connection.on(Status.Destroyed, () => queue.destroy(true));
    connection.subscribe(queue.player);
    await entersState(connection, Status.Ready, 15000);
    const ping = formatVoicePing(connection);
    console.log(`[voice] ${queue.guildId} connected=${Date.now() - startedAt}ms${ping ? ` ${ping}` : ''}`);
  } catch (err) {
    const status = queue.connection?.state?.status ?? 'none';
    const detail = err?.code ?? err?.message ?? err?.name ?? 'unknown';
    console.warn(`[voice] ${queue.guildId} connect failed in ${Date.now() - startedAt}ms (status=${status}): ${String(detail).slice(0, 200)}`);
    queue.destroy(true, { cancelJobs: false });
    throw Error('Could not join voice. Check the Connect and Speak permissions.');
  }
}
