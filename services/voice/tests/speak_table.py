"""Turns spoken_table.json into sound files for a native listener (ca2-d). It calls Sarvam 600 times and costs
money, so only the owner runs it, with SARVAM_API_KEY set. A file that exists is not made again.

    python tests/speak_table.py <folder outside the repository> [hi-IN | te-IN | en-IN]
"""

import asyncio
import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(HERE.parent))


def outside(folder: str) -> Path:
    path = Path(folder).resolve()
    if path.is_relative_to(ROOT):
        raise SystemExit("Choose a folder outside the repository.")
    return path


async def main(folder: Path, languages: list[str]) -> None:
    from livekit.agents.utils import http_context

    from voice_service.engine.sarvam_livekit import SarvamLiveKitEngine
    from voice_service.spoken import spoken
    from voice_service.voices import VOICES, default_voice

    table = json.loads((HERE / "spoken_table.json").read_text(encoding="utf-8"))
    engine = SarvamLiveKitEngine(os.environ["SARVAM_API_KEY"])
    async with http_context.open():
        for language in [voice.language for voice in VOICES if voice.language in languages or not languages]:
            tts = engine.make_tts(default_voice(language), 1.0)
            (folder / language).mkdir(parents=True, exist_ok=True)
            for number, row in enumerate(table[language], 1):
                file = folder / language / f"{number:03}-{row['kind']}.wav"
                if not file.exists():
                    frame = await tts.synthesize(spoken(row["text"], (), language)).collect()
                    file.write_bytes(frame.to_wav_bytes())


if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    asyncio.run(main(outside(sys.argv[1]), sys.argv[2:]))
