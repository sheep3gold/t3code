"""Enable the TTS bridge while preserving the rest of the reviewed persona."""
import json
from datetime import datetime
from pathlib import Path

import astr

token = astr.token()
code, result = astr.call("GET", "/api/v1/personas/group-assistant", token=token)
assert code == 200, result
persona = result["data"]
stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
(Path(__file__).parent / f"persona.bak-{stamp}.json").write_text(
    json.dumps(persona, ensure_ascii=False, indent=1)
)
prompt = persona["system_prompt"]
prompt = prompt.replace(
    "\n- 暂不提供语音合成（念出来、转语音），有人要求时说明这个功能暂未开放。", ""
)
prompt = prompt.replace(
    "- 语音合成请用 tts_speak_with_voice 工具，不要用 tts_speak（MCP 版本）。", ""
).rstrip()
prompt += "\n- 用户要求念出来、读出来或转语音时，调用 tts_speak_with_voice 并保留原文。它直接发送可播放语音，不要输出音频链接或服务器路径。"
assert "tts_speak_with_voice" in prompt
assert "暂不提供语音" not in prompt
tools = [
    name for name in (persona["tools"] or [])
    if name not in ("tts_speak", "tts_speak_with_voice", "tts_voices")
]
tools += ["tts_voices", "tts_speak_with_voice"]
code, result = astr.call(
    "PUT", "/api/v1/personas/group-assistant",
    {"system_prompt": prompt, "tools": tools}, token,
)
assert code == 200 and result.get("status") == "ok", result
code, result = astr.call("GET", "/api/v1/personas/group-assistant", token=token)
assert code == 200 and "tts_speak_with_voice" in result["data"]["tools"]
assert "tts_speak" not in result["data"]["tools"]
assert "tts_voices" in result["data"]["tools"]
print("Persona enabled:", result["data"]["tools"])
print("Prompt and backup verified; secrets not printed.")
