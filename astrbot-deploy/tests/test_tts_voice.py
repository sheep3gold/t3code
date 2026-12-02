import asyncio
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from tts_voice import main, transport


class Event:
    def __init__(self, platform="webchat", kind="2"):
        self.extra = {}
        self.platform = platform
        self.sent = []
        self.adapter = SimpleNamespace(
            client_id="robot", upload_media=AsyncMock(return_value="media"),
            get_access_token=AsyncMock(return_value="secret"),
        )
        self.message_obj = SimpleNamespace(raw_message=SimpleNamespace(
            conversation_type=kind, conversation_id="current-group", sender_staff_id="current-user",
        ))

    def get_extra(self, key, default=None):
        return self.extra.get(key, default)

    def set_extra(self, key, value):
        self.extra[key] = value

    def get_platform_name(self):
        return self.platform

    async def send(self, message):
        path = Path(message.chain[0].file)
        assert path.exists()
        self.sent.append(path.read_bytes())


@pytest.mark.parametrize("text", ["", " ", "中" * 601])
def test_bad_text(text):
    with pytest.raises(main.VoiceError):
        main.split_text(text)


@pytest.mark.parametrize("text", ["你好", "中" * 600, "这是一句话。" * 60, "a" * 179 + "。后面"])
def test_lossless_bounded_chunks(text):
    parts = main.split_text(text)
    assert "".join(parts) == text.strip()
    assert all(0 < len(p) <= main.CHUNK_CHARS for p in parts)


@pytest.fixture
def plugin(monkeypatch, tmp_path):
    monkeypatch.setattr(main, "get_astrbot_data_path", lambda: str(tmp_path))
    monkeypatch.setattr(main, "read_token", lambda: "secret")
    obj = object.__new__(main.TtsVoicePlugin)
    obj._busy = asyncio.Lock()
    return obj


def test_send_then_cleanup_and_deduplicate(plugin, monkeypatch, tmp_path):
    async def synth(session, text, voice, target):
        target.write_bytes(b"audio")
    monkeypatch.setattr(main, "synthesize", synth)
    event = Event()
    async def run():
        results = [r async for r in plugin.speak(event, "中" * 400)]
        assert len(event.sent) == 3
        assert len(results) == 3
        assert not list((tmp_path / "temp").iterdir())
        again = [r async for r in plugin.speak(event, "中" * 400)]
        assert "不重复发送" in again[0]
        assert len(event.sent) == 3
    asyncio.run(run())


def test_failure_is_not_success_and_no_secret_leak(plugin, monkeypatch, tmp_path):
    async def synth(session, text, voice, target):
        target.write_bytes(b"audio")
    async def fail(*args):
        raise RuntimeError("secret /private/path")
    monkeypatch.setattr(main, "synthesize", synth)
    monkeypatch.setattr(main, "send_audio", fail)
    async def run():
        result = "".join([r async for r in plugin.speak(Event(), "你好")])
        assert "已提交 0 段" in result
        assert "secret" not in result and "/private" not in result
        assert not list((tmp_path / "temp").iterdir())
    asyncio.run(run())


def test_busy_does_not_queue(plugin):
    async def run():
        async with plugin._busy:
            result = [r async for r in plugin.speak(Event(), "你好")]
            assert "正在处理" in result[0]
    asyncio.run(run())


def test_cancellation_cleans_files_and_unlocks(plugin, monkeypatch, tmp_path):
    async def cancel(session, text, voice, target):
        target.write_bytes(b"audio")
        raise asyncio.CancelledError()
    monkeypatch.setattr(main, "synthesize", cancel)
    async def run():
        with pytest.raises(asyncio.CancelledError):
            await anext(plugin.speak(Event(), "你好"))
        assert not plugin._busy.locked()
        assert not list((tmp_path / "temp").iterdir())
    asyncio.run(run())


@pytest.mark.parametrize("kind,key,target", [("2", "openConversationId", "current-group"), ("1", "userIds", ["current-user"])])
def test_only_current_conversation_target(kind, key, target):
    route, payload = transport.destination(Event("dingtalk", kind))
    assert payload[key] == target
    assert payload["msgKey"] == "sampleAudio"


def test_missing_target_rejected():
    event = Event("dingtalk")
    event.message_obj.raw_message.conversation_id = ""
    with pytest.raises(RuntimeError):
        transport.destination(event)


class Response:
    status = 200

    def __init__(self, result):
        self.result = result

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        pass

    async def json(self):
        return self.result


class Session(Response):
    def post(self, *args, **kwargs):
        return Response(self.result)


@pytest.mark.parametrize("result,accepted", [
    ({"processQueryKey": "ok"}, True),
    ({"code": "Forbidden"}, False),
    ({"processQueryKey": "ok", "invalidStaffIdList": ["user"]}, False),
    ({"processQueryKey": "ok", "flowControlledStaffIdList": ["user"]}, False),
    ({}, False),
])
def test_dingtalk_ack_required(monkeypatch, tmp_path, result, accepted):
    monkeypatch.setattr(transport, "convert_audio_format", AsyncMock(return_value="audio.ogg"))
    monkeypatch.setattr(transport, "get_media_duration", AsyncMock(return_value=1500))
    monkeypatch.setattr(transport.aiohttp, "ClientSession", lambda **kw: Session(result))
    async def run():
        if accepted:
            await transport.send_audio(Event("dingtalk"), tmp_path / "audio.wav")
        else:
            with pytest.raises(RuntimeError):
                await transport.send_audio(Event("dingtalk"), tmp_path / "audio.wav")
    asyncio.run(run())


def test_upstream_task_id_rejected_before_download(tmp_path):
    session = Session({"status": "done", "task_id": "../secrets", "audio_url": "https://other/"})
    with pytest.raises(main.VoiceError):
        asyncio.run(main.synthesize(session, "hello", "Xiaoyu", tmp_path / "test.wav"))
