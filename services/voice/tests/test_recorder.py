"""Exact times, with made-up sound. The file is decoded again, so the encoder is tested as well."""

import asyncio
import hashlib
import io

import av
import numpy as np
import pytest
from fakes import T0, fast, now

from voice_service import recorder as module
from voice_service.recorder import RATE, Recorder

FRAME = RATE // 50  # 20 ms
MAX = 16_777_216


def tone(seconds, hertz=440, level=8000, rate=RATE):
    t = np.arange(round(seconds * rate)) / rate
    return (np.sin(2 * np.pi * hertz * t) * level).astype(np.int16)


def decode(data):
    parts = []
    with av.open(io.BytesIO(data)) as container:
        stream = container.streams.audio[0]
        assert (stream.codec_context.name.removeprefix("lib"), stream.codec_context.channels) == ("opus", 2)
        resampler = av.AudioResampler(format="s16", layout="stereo", rate=RATE)
        for frame in container.decode(stream):
            parts += [f.to_ndarray().reshape(-1, 2) for f in resampler.resample(frame)]
        parts += [f.to_ndarray().reshape(-1, 2) for f in resampler.resample(None)]
    return np.concatenate(parts)


def stretches(channel, threshold=300, gap=0.1):
    """[(start, end)] in seconds of everything that is not silence. Holes under `gap` are inside a tone."""
    loud = np.flatnonzero(np.abs(channel.astype(int)) > threshold)
    if not len(loud):
        return []
    breaks = np.flatnonzero(np.diff(loud) > gap * RATE)
    return [
        (a / RATE, b / RATE)
        for a, b in zip(loud[np.r_[0, breaks + 1]], loud[np.r_[breaks, len(loud) - 1]], strict=True)
    ]


def near(found, expected, seconds=0.03):
    assert len(found) == len(expected), (found, expected)
    for pair, wanted in zip(found, expected, strict=True):
        assert pair == pytest.approx(wanted, abs=seconds), (found, expected)


async def at(moment):
    await asyncio.sleep(max(0.0, T0 + moment - now()))


async def speak(recorder, start, seconds, hertz=440, **more):
    """The caller speaks from `start`. Each frame arrives when it ends."""
    sound = tone(seconds, hertz)
    for n in range(len(sound) // FRAME):
        await at(start + (n + 1) * 0.02)
        recorder.caller_sound(sound[n * FRAME : (n + 1) * FRAME].tobytes(), RATE, **more)


async def opened(max_bytes=MAX, notice=0.0) -> Recorder:
    recorder = Recorder(max_bytes, clock=now)
    recorder.start(now())
    await at(notice)
    recorder.notice_done()
    return recorder


@fast
async def test_length_sides_and_times():
    recorder = await opened()
    await speak(recorder, 1, 2)
    await at(6)
    recorder.agent_sound(tone(1.5, 700).tobytes(), RATE, T0 + 3.7)
    await at(8)
    recording = await recorder.close()
    sound = decode(recording.data)
    assert recording.seconds == pytest.approx(8, abs=0.001) and len(sound) / RATE == pytest.approx(
        8, abs=0.05
    )
    near(stretches(sound[:, 0]), [(1, 3)])
    near(stretches(sound[:, 1]), [(3.7, 5.2)])
    assert recording.sha256 == hashlib.sha256(recording.data).hexdigest()
    assert (recording.content_type, recording.data[:4]) == ("audio/ogg", b"OggS")
    assert "OggS" not in repr(recording)


@pytest.mark.parametrize("both", [False, True])
def test_a_side_is_not_heard_on_the_other(both):
    @fast
    async def run():
        recorder = await opened()
        talk = asyncio.create_task(speak(recorder, 0, 10, 440))
        if both:
            await at(8)
            recorder.agent_sound(tone(4, 1900).tobytes(), RATE, T0 + 3)
        await talk
        sound = decode((await recorder.close()).data).astype(float)

        def strength(channel, hertz):
            part = channel[4 * RATE : 6 * RATE]
            return np.abs(np.fft.rfft(part * np.hanning(len(part))))[hertz * 2 - 3 : hertz * 2 + 4].max()

        # At least 40 dB apart: far under what a person hears beside the voice of that side.
        assert strength(sound[:, 1], 440) < strength(sound[:, 0], 440) / 100
        if both:
            assert strength(sound[:, 0], 1900) < strength(sound[:, 1], 1900) / 100

    run()


@fast
async def test_nothing_before_the_end_of_the_notice():
    recorder = Recorder(MAX, clock=now)
    recorder.start(now())
    talk = asyncio.create_task(speak(recorder, 0, 6))
    await at(3)
    recorder.agent_sound(tone(3, 700).tobytes(), RATE, T0)  # the notice itself
    recorder.notice_done(now())
    await at(4.5)
    recorder.agent_sound(tone(2, 700).tobytes(), RATE, T0 + 2.5)  # begins before the end of the notice
    await talk
    sound = decode((await recorder.close()).data)
    assert np.abs(sound[: round(2.95 * RATE)]).max() < 100
    near(stretches(sound[:, 0]), [(3, 6)])
    near(stretches(sound[:, 1]), [(3, 4.5)])


@fast
async def test_a_notice_that_never_ends_leaves_no_recording():
    recorder = Recorder(MAX, clock=now)
    recorder.start(now())
    await speak(recorder, 0, 3)
    assert await recorder.close() is None
    never_answered = Recorder(MAX, clock=now)
    never_answered.notice_done()
    never_answered.caller_sound(tone(1).tobytes(), RATE)
    assert await never_answered.close() is None


@fast
async def test_a_cut_sentence_is_cut_in_the_file():
    recorder = await opened()
    await at(5)
    made = tone(4, 700)
    recorder.agent_sound(made[: round(0.8 * RATE)].tobytes(), RATE, T0 + 1)
    recorder.agent_sound(tone(0.5, 700).tobytes(), RATE, T0 + 3)
    near(stretches(decode((await recorder.close()).data)[:, 1]), [(1, 1.8), (3, 3.5)])


@fast
async def test_after_a_takeover_the_missing_part_is_silence():
    recorder = Recorder(MAX, clock=now)
    recorder.start(now() - 200)
    recorder.notice_done()
    await speak(recorder, 1, 1)
    recording = await recorder.close()
    assert recording.seconds == pytest.approx(202, abs=0.01)
    near(stretches(decode(recording.data)[:, 0]), [(201, 202)])


@fast
async def test_a_long_call_holds_little_raw_sound_and_keeps_its_times():
    recorder = await opened()
    silence = np.zeros(RATE, dtype=np.int16).tobytes()
    for second in range(300):
        await at(second + 1)
        loud = second in (10, 150, 290)
        recorder.caller_sound(tone(1).tobytes() if loud else silence, RATE)
        if second in (60, 280):
            recorder.agent_sound(
                tone(45, 700).tobytes(), RATE, T0 + second + 1 - 45
            )  # one long sentence, told at its end
        held = sum(len(s) for _, s in recorder._tracks[0].frames) + sum(len(s) for _, s in recorder._agent)
        assert held < 2 * (module.LAG + 10) * RATE
    recording = await recorder.close()
    sound = decode(recording.data)
    near(stretches(sound[:, 0]), [(10, 11), (150, 151), (290, 291)])
    near(stretches(sound[:, 1]), [(16, 61), (236, 281)])
    assert len(recording.data) < 300 * 48_000 / 8 * 1.2


@pytest.mark.parametrize("late, lasting", [(0.2, 3), (0.5, 4), (1.0, 14)])
def test_a_held_up_network_does_not_move_the_caller(late, lasting):
    @fast
    async def run():
        recorder = await opened()
        sound = np.concatenate(
            [np.zeros(5 * RATE, dtype=np.int16), tone(2), np.zeros(18 * RATE, dtype=np.int16)]
        )
        for n in range(len(sound) // FRAME):
            spoken = (n + 1) * 0.02
            await at(spoken + (late if 4 < spoken <= 4 + lasting else 0))
            recorder.caller_sound(sound[n * FRAME : (n + 1) * FRAME].tobytes(), RATE)
        near(stretches(decode((await recorder.close()).data)[:, 0]), [(5, 7)])

    run()


@fast
async def test_the_new_track_of_a_reconnect_does_not_move_the_old_one():
    recorder = await opened()
    quiet = np.zeros(FRAME, dtype=np.int16).tobytes()
    beep = tone(1)
    for n in range(500):
        spoken = (n + 1) * 0.02
        await at(spoken)
        if spoken <= 6:
            index = n - 100  # the beep is from 2 to 3 s
            recorder.caller_sound(
                beep[index * FRAME : (index + 1) * FRAME].tobytes() if 0 <= index < 50 else quiet, RATE
            )
        if spoken > 5:
            recorder.caller_sound(quiet, RATE, track=1)
    near(stretches(decode((await recorder.close()).data)[:, 0]), [(2, 3)])


@fast
async def test_sound_at_another_rate():
    recorder = await opened()
    await at(3)
    recorder.agent_sound(tone(1, 440, rate=16_000).tobytes(), 16_000, T0 + 1)
    near(stretches(decode((await recorder.close()).data)[:, 1]), [(1, 2)])


@fast
async def test_a_full_file_stops_and_keeps_what_exists(caplog, monkeypatch):
    monkeypatch.setattr(module, "LAG", 5.0)
    noise = np.random.default_rng(1).integers(-9000, 9000, RATE, dtype=np.int16).tobytes()
    recorder = await opened(max_bytes=200_000)
    for second in range(120):
        await at(second + 1)
        recorder.caller_sound(noise, RATE)
    recording = await recorder.close()
    assert 100_000 < len(recording.data) <= 200_000
    assert 10 < recording.seconds < 119
    assert len(decode(recording.data)) / RATE == pytest.approx(recording.seconds, abs=0.05)
    assert caplog.text.count("recording_full") == 1


@fast
async def test_an_encoder_problem_never_reaches_the_call(monkeypatch, caplog):
    def broken(*_):
        raise RuntimeError("marked words")

    monkeypatch.setattr(module, "LAG", 0.0)
    monkeypatch.setattr(module._OggOpus, "add", broken)
    recorder = await opened()
    await speak(recorder, 0, 12)
    recorder.agent_sound(tone(1).tobytes(), RATE, now())
    assert await recorder.close() is None
    assert "recording_failed" in caplog.text


@fast
async def test_discard_forgets_everything():
    recorder = await opened()
    await speak(recorder, 0, 2)
    recorder.discard()
    recorder.caller_sound(tone(1).tobytes(), RATE)
    assert not recorder._tracks and not recorder._agent and recorder._ogg is None
    assert await recorder.close() is None


@pytest.mark.parametrize("wait", [0.0, 4.999, 5.0, 5.001, 7.3])
def test_closing_while_the_encoder_works(monkeypatch, wait):
    @fast
    async def run():
        monkeypatch.setattr(module, "LAG", 0.0)
        recorder = await opened()
        talk = asyncio.create_task(speak(recorder, 0, 7))
        await asyncio.sleep(wait)
        recording = await recorder.close()
        talk.cancel()
        assert (recording is None) == (wait == 0)
        if recording:
            assert recording.seconds == pytest.approx(wait, abs=0.02)
            decode(recording.data)

    run()
