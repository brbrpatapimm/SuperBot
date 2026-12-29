"""One local yt-dlp instance. Only canonical video IDs cross the request pipe."""
import contextlib
import json
import re
import sys

# Use the same zip application that passed the bot's yt-dlp checks.
sys.path.insert(0, sys.argv[1])
protocol = sys.stdout


def reply(value):
    print(json.dumps(value, ensure_ascii=True), file=protocol, flush=True)


def run():
    from yt_dlp import YoutubeDL

    options = {
        "quiet": True, "no_warnings": True, "noplaylist": True,
        "cachedir": False, "source_address": "0.0.0.0",
        "socket_timeout": 5, "retries": 0, "extractor_retries": 0,
        "extractor_args": {"youtube": {"player_client": ["ios_producer"]}},
        "format": "bestaudio[protocol=https][acodec=opus]/bestaudio[protocol=https]",
    }
    with YoutubeDL(options) as ydl:
        ydl.get_info_extractor("Youtube")
        reply({"ready": True})
        for line in sys.stdin:
            video = line.strip()
            if not re.fullmatch(r"[A-Za-z0-9_-]{11}", video):
                reply(None)
                continue
            try:
                info = ydl.extract_info("https://www.youtube.com/watch?v=" + video,
                                        download=False, ie_key="Youtube")
                if info.get("id") != video or info.get("is_live") or info.get("protocol") != "https":
                    reply(None)
                    continue
                reply({key: info.get(key) for key in
                       ("url", "acodec", "asr", "audio_channels")})
            except Exception:
                reply(None)


if __name__ == "__main__":
    with contextlib.redirect_stdout(sys.stderr):
        run()