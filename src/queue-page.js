function clip(value, size) {
  const text = String(value);
  return text.length <= size ? text : text.slice(0, size - 1).toWellFormed() + '…';
}

export function queuePage(queue, page, duration) {
  const pages = Math.max(1, Math.ceil(queue.tracks.length / 10));
  if (!Number.isInteger(page) || page < 1 || page > pages) throw Error('Choose a page from 1 to ' + pages + '.');
  const start = (page - 1) * 10;
  const rows = queue.tracks.slice(start, start + 10).map((track, i) =>
    clip((start + i + 1) + '. ' + track.title + ' (' + duration(track.durationSec) + ')', 100));
  const t = queue.current;
  return {
    title: 'SuperBot Queue · ' + page + '/' + pages, color: 0x5865f2,
    fields: [
      { name: queue.paused ? 'Paused' : 'Current track', value: t ? clip(t.title + ' · ' + t.requestedBy, 1024) : '-' },
      { name: 'Up next (' + queue.tracks.length + ')', value: rows.join('\n') || 'Queue is empty.' },
      { name: 'Volume', value: queue.volume + '%', inline: true },
      { name: 'Loop', value: queue.loopMode, inline: true }
    ]
  };
}
