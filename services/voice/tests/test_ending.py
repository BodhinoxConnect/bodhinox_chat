"""Ending the room, for every reason (design 3.16)."""

import asyncio

import pytest
from fakes import FakeRoom, fast

from voice_service.ending import EndCallRule, end_room, hang_up, keep_hanging_up
from voice_service.engine.base import RoomNotFound


def errors(count: int) -> list[Exception]:
    return [RuntimeError("room-marked")] * count


@fast
async def test_delete_works_at_once():
    room = FakeRoom()
    assert await end_room(room) is True
    assert room.journal == ["delete", "shutdown"]


@fast
async def test_delete_fails_once_and_then_works():
    room = FakeRoom()
    room.delete_errors = errors(1)
    assert await end_room(room) is True
    assert room.journal == ["delete", "delete", "shutdown"]


@fast
async def test_not_found_counts_as_done():
    room = FakeRoom()
    room.delete_errors = [RoomNotFound()]
    assert await end_room(room) is True
    assert room.journal == ["delete", "shutdown"]


@fast
async def test_delete_always_fails_then_the_caller_is_removed():
    room = FakeRoom()
    room.delete_errors = errors(3)
    assert await end_room(room) is True
    assert room.journal == ["delete", "delete", "delete", "remove_caller", "shutdown"]


@fast
async def test_both_fail_hangup_failed_is_an_error_and_the_job_still_ends(caplog):
    room = FakeRoom()
    room.delete_errors, room.remove_errors = errors(3), errors(1)
    assert await end_room(room) is False
    assert room.journal == ["delete", "delete", "delete", "remove_caller", "shutdown"]
    assert [record.levelname for record in caplog.records if "hangup_failed" in record.getMessage()] == [
        "ERROR"
    ]
    assert "room-marked" not in caplog.text


@fast
async def test_a_try_that_never_answers_is_given_up_after_2_seconds():
    room = FakeRoom()

    async def hangs() -> None:
        room.journal.append("delete")
        await asyncio.Event().wait()

    room.delete = hangs
    room.remove_caller = hangs
    assert await end_room(room) is False
    assert room.journal == ["delete"] * 4 + ["shutdown"]
    assert asyncio.get_running_loop().time() == pytest.approx(8.0)


@fast
async def test_shutdown_is_called_even_when_ending_is_cancelled():
    room = FakeRoom()

    async def hangs() -> None:
        await asyncio.Event().wait()

    room.delete = hangs
    task = asyncio.create_task(end_room(room))
    await asyncio.sleep(1)
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)
    assert room.journal == ["shutdown"]


@fast
async def test_after_a_failure_both_steps_are_tried_again_after_2_seconds_and_then_every_15():
    room = FakeRoom()
    room.delete_errors, room.remove_errors = errors(7), errors(2)
    await keep_hanging_up(room)
    assert asyncio.get_running_loop().time() == pytest.approx(32.0)
    assert room.journal == ["delete", "delete", "delete", "remove_caller"] * 2 + ["delete", "delete"]
    assert await hang_up(FakeRoom()) is True


# ---- the end_call rule ----


async def goodbye() -> bool:
    await asyncio.sleep(1)
    return True


@fast
async def test_the_rule_ignores_the_tool_before_the_callers_first_stored_turn():
    rule = EndCallRule()
    assert await rule.run(goodbye) is False
    assert asyncio.get_running_loop().time() == 0, "nothing was said"
    rule.caller_turn_stored()
    assert await rule.run(goodbye) is True
    assert asyncio.get_running_loop().time() == pytest.approx(2.5)


@pytest.mark.parametrize("after, ends", [(0.5, False), (1.0, False), (2.4, False), (2.6, True)])
@fast
async def test_the_callers_words_during_the_goodbye_or_just_after_cancel_the_end(after, ends):
    rule = EndCallRule()
    rule.caller_turn_stored()
    asyncio.get_running_loop().call_later(after, rule.caller_speaks)
    assert await rule.run(goodbye) is ends


@fast
async def test_a_goodbye_that_was_not_played_to_its_end_cancels_the_end():
    rule = EndCallRule()
    rule.caller_turn_stored()

    async def interrupted() -> bool:
        return False

    assert await rule.run(interrupted) is False


@fast
async def test_a_second_end_call_during_the_goodbye_is_ignored():
    rule = EndCallRule()
    rule.caller_turn_stored()
    first = asyncio.create_task(rule.run(goodbye))
    await asyncio.sleep(0.5)
    assert await rule.run(goodbye) is False
    assert await first is True


@fast
async def test_speech_before_the_goodbye_does_not_cancel_it():
    rule = EndCallRule()
    rule.caller_turn_stored()
    rule.caller_speaks()  # the caller's own "bye" came before the tool
    assert await rule.run(goodbye) is True
