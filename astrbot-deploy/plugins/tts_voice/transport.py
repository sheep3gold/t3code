"""DingTalk delivery with acknowledgement; other adapters use Record messages."""
import asyncio
import json
from pathlib import Path

import aiohttp
from astrbot.api.event import MessageChain
from astrbot.api.message_components import Record
from astrbot.core.utils.media_utils import convert_audio_format, get_media_duration


def destination(event):
    adapter = event.adapter
    incoming = event.message_obj.raw_message
    payload = {"robotCode": adapter.client_id, "msgKey": "sampleAudio"}
    if str(getattr(incoming, "conversation_type", "")) == "2":
        target = getattr(incoming, "conversation_id", "")
        route = "groupMessages/send"
        payload["openConversationId"] = target
    else:
        target = getattr(incoming, "sender_staff_id", "")
        route = "oToMessages/batchSend"
        payload["userIds"] = [target]
    if not target:
        raise RuntimeError("Missing current DingTalk conversation target")
    return route, payload


async def send_audio(event, audio: Path):
    if event.get_platform_name() != "dingtalk":
        await event.send(MessageChain([Record(file=str(audio))]))
        return
    # The upstream Record branch logs and swallows upload/send errors. Use the same
    # endpoints here, but require an accepted response before reporting success.
    route, payload = destination(event)
    async with asyncio.timeout(25):
        converted = await convert_audio_format(
            str(audio), "ogg", output_path=str(audio.with_suffix(".ogg"))
        )
        duration = await get_media_duration(converted)
        if not duration:
            raise RuntimeError("Cannot measure generated audio")
        adapter = event.adapter
        media_id = await adapter.upload_media(converted, "voice")
        if not media_id:
            raise RuntimeError("DingTalk media upload failed")
        token = await adapter.get_access_token()
        if not token:
            raise RuntimeError("DingTalk access token unavailable")
        payload["msgParam"] = json.dumps({"mediaId": media_id, "duration": str(duration)})
        async with aiohttp.ClientSession(
            timeout=aiohttp.ClientTimeout(total=15),
            headers={"x-acs-dingtalk-access-token": token},
        ) as session:
            async with session.post(
                "https://api.dingtalk.com/v1.0/robot/" + route,
                json=payload, allow_redirects=False,
            ) as response:
                if response.status != 200:
                    raise RuntimeError("DingTalk rejected voice message")
                result = await response.json()
                if result.get("code") not in (None, 0, "0", "OK") or result.get("errcode", 0) != 0:
                    raise RuntimeError("DingTalk returned an application error")
                if result.get("invalidStaffIdList") or result.get("flowControlledStaffIdList"):
                    raise RuntimeError("DingTalk rejected private message recipient")
                if not result.get("processQueryKey"):
                    raise RuntimeError("DingTalk did not acknowledge voice message")
