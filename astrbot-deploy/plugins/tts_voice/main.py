"""Bridge tool-hub TTS to playable messages, without exposing credentials or paths."""
import asyncio
import hashlib
import json
import re
import tempfile
from pathlib import Path

import aiohttp
from astrbot.api.event import AstrMessageEvent, filter
from astrbot.api.star import Context, Star
from astrbot.core.utils.astrbot_path import get_astrbot_data_path

from .transport import send_audio

BASE = "http://100.65.172.61:8770"
MAX_CHARS = 600
CHUNK_CHARS = 180
MAX_BYTES = 24 * 1024 * 1024


class VoiceError(Exception):
    pass


def split_text(text):
    text = text.strip()
    if not text or len(text) > MAX_CHARS:
        raise VoiceError(f"请输入 1–{MAX_CHARS} 字；较长文章请分次提交。")
    chunks = []
    while text:
        end = min(len(text), CHUNK_CHARS)
        if end < len(text):
            boundary = max(text.rfind(p, 0, end) for p in "。！？；.!?;\n")
            if boundary >= end // 2:
                end = boundary + 1
        chunks.append(text[:end])
        text = text[end:]
    return chunks


def read_token():
    try:
        config = json.loads((Path(get_astrbot_data_path()) / "mcp_server.json").read_text())
        token = config["mcpServers"]["toolhub"]["headers"]["X-Tool-Token"]
        if not token:
            raise ValueError("empty token")
        return token
    except (OSError, ValueError, KeyError, TypeError):
        raise VoiceError("语音服务凭据未配置，请联系管理员。") from None


async def synthesize(session, text, voice, target):
    # tool-hub 内部对 429 引擎忙已重试 3 次（2s/5s/8s 退避），插件不再额外重试。
    # 超时 110s 必须低于 AstrBot 的 120s per-yield 限制，否则第一块还没 yield 就被杀。
    async with session.post(
        BASE + "/api/tts/speak", json={"text": text, "voice": voice},
        timeout=aiohttp.ClientTimeout(total=110), allow_redirects=False,
    ) as response:
        if response.status == 429:
            raise VoiceError("语音引擎正忙，请稍后重试。")
        if response.status != 200:
            raise VoiceError(f"语音合成失败（HTTP {response.status}），请稍后重试或更换音色。")
        result = await response.json()
    task_id = result.get("task_id", "")
    if result.get("status") != "done" or not re.fullmatch(r"tts_[a-f0-9]+", task_id):
        raise VoiceError("语音服务未返回已完成的音频。")
    # Derive the URL from a validated ID; never follow an upstream URL with the token.
    async with session.get(
        f"{BASE}/api/tts/tasks/{task_id}/audio",
        timeout=aiohttp.ClientTimeout(total=10), allow_redirects=False,
    ) as response:
        if response.status != 200:
            raise VoiceError(f"音频下载失败（HTTP {response.status}）。")
        size = 0
        with target.open("wb") as output:
            async for chunk in response.content.iter_chunked(65536):
                size += len(chunk)
                if size > MAX_BYTES:
                    raise VoiceError("音频超过下载大小限制。")
                output.write(chunk)
        if not size:
            raise VoiceError("语音服务返回了空音频。")


class TtsVoicePlugin(Star):
    def __init__(self, context: Context):
        super().__init__(context)
        self._busy = asyncio.Lock()

    @filter.llm_tool(name="tts_speak_with_voice")
    async def speak(self, event: AstrMessageEvent, text: str, voice: str = "Xiaoyu"):
        """把文字念出来并直接发送可播放的语音消息；不要返回音频链接。每次最多600字，自动分段。仅在用户要求念出来或转语音时调用。

        Args:
            text(string): 要朗读的原文，1至600字。不要擅自概括。
            voice(string): 内置音色名，默认Xiaoyu；可通过tts_voices查询。
        """
        sent = 0
        try:
            chunks = split_text(text)
            if not isinstance(voice, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", voice):
                raise VoiceError("音色名称无效，请用 tts_voices 查询。")
            key = hashlib.sha256((voice + "\0" + text).encode()).hexdigest()
            used = event.get_extra("tts_voice_requests", [])
            if key in used:
                raise VoiceError("本轮已处理这段朗读请求，不重复发送。")
            if used:
                raise VoiceError("每条消息最多发起一次朗读；请发新消息继续。")
            if self._busy.locked():
                raise VoiceError("语音服务正在处理其他朗读，请稍后重试。")
            async with self._busy:
                event.set_extra("tts_voice_requests", [key])
                token = read_token()
                temp_root = Path(get_astrbot_data_path()) / "temp"
                temp_root.mkdir(parents=True, exist_ok=True)
                async with aiohttp.ClientSession(headers={"X-Tool-Token": token}) as session:
                    for index, chunk in enumerate(chunks, 1):
                        with tempfile.TemporaryDirectory(prefix="tts-voice-", dir=temp_root) as directory:
                            audio = Path(directory) / "speech.wav"
                            await synthesize(session, chunk, voice, audio)
                            # Await delivery before deleting files. DingTalk failures must propagate.
                            await send_audio(event, audio)
                            sent += 1
                        yield f"语音第 {index}/{len(chunks)} 段已提交到当前会话。不要输出服务器路径或链接，不要再次合成。"
        except VoiceError as error:
            yield f"{error} 已提交 {sent} 段；不要自动重试已提交的片段。"
        except (aiohttp.ClientError, TimeoutError):
            yield f"语音服务或消息平台连接超时/失败，已提交 {sent} 段。发送结果可能不确定，不要自动重试。"
        except Exception:
            # Never return HTTP bodies, credentials, local paths or exception repr to the model.
            yield f"语音处理失败，已提交 {sent} 段。请联系管理员检查服务；不要声称发送成功。"
