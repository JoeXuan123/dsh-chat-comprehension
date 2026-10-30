import os
import sys

# Sambert 走 DashScope 的旧版 WebSocket 接口：
#   SpeechSynthesizer.call(model, text, format=...)
# 新版 client.audio.tts.synthesize 走的是 CosyVoice/Qwen 的 HTTP 路径，
# 拿 sambert-* 模型会回 "Request text is invalid"（2026-10-27 实测）。
from dashscope.audio.tts import SpeechSynthesizer

api_key = os.environ.get("DASHSCOPE_API_KEY", "").strip()
model = os.environ.get("TTS_MODEL", "sambert-zhida-v1").strip() or "sambert-zhida-v1"
workspace = os.environ.get("TTS_WORKSPACE", "").strip()
text = sys.stdin.read()

if not api_key:
    print("缺少 DASHSCOPE_API_KEY", file=sys.stderr)
    sys.exit(2)
if not text.strip():
    print("要读的文字是空的", file=sys.stderr)
    sys.exit(2)

try:
    kwargs = {"model": model, "text": text, "format": "wav", "sample_rate": 24000}
    if workspace:
        kwargs["workspace"] = workspace
    result = SpeechSynthesizer.call(**kwargs)
    response = result.get_response()
    status = getattr(response, "status_code", None)
    message = getattr(response, "message", "") or getattr(response, "code", "")
    if status is not None and int(status) != 200:
        raise RuntimeError("status=%s %s" % (status, message))
    audio = result.get_audio_data()
    if not audio:
        raise RuntimeError("SDK 没返回音频%s" % (("：" + str(message)) if message else ""))
    sys.stdout.buffer.write(audio)
except Exception as error:  # noqa: BLE001 — 把 SDK 的原始错误带回宿主，页面才能显示
    print("%s: %s" % (type(error).__name__, error), file=sys.stderr)
    sys.exit(1)
