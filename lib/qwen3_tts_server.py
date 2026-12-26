"""
qwen3_tts_server.py —— 本机跑 Qwen3-TTS 的小服务（OpenAI 兼容），给 dsh-chat-comprehension 用。

只用 Python 标准库起 HTTP 服务；模型推理用通义官方的 `qwen-tts` 包（pip install qwen-tts）。
Windows / macOS / Linux 都能跑：有 NVIDIA 显卡用 CUDA，苹果芯片用 MPS，都没有就用 CPU（慢但能用）。
不需要 FlashAttention；装了且在 CUDA 上才会用。

接口：
  GET  /health             {"ok":true,"model":...,"device":...,"task":...,"speakers":[...]}
  GET  /v1/audio/voices    {"voices":[...]}
  POST /v1/audio/speech    OpenAI 兼容：{input, voice, language?, instructions?, ref_audio?, ref_text?,
                           response_format?: "wav"}；回 WAV（16 位单声道）

用法：
  python qwen3_tts_server.py --model Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice --source modelscope \
      --models-dir ~/.dsh/tts-qwen3/models --device auto --port 8077
只监听 127.0.0.1（--host 可改；改成 0.0.0.0 就是让局域网 / 宿主机访问，自己确认网络安全）。
"""
import argparse
import hmac
import io
import json
import os
import sys
import threading
import traceback
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MAX_BODY = 32 * 1024 * 1024
MAX_TEXT = 2000


def log(msg):
    print("[qwen3-tts] " + str(msg), file=sys.stderr, flush=True)


def resolve_model(args):
    """返回 from_pretrained 能吃的东西：本地目录，或 HuggingFace 仓库名。"""
    name = args.model
    if os.path.isdir(os.path.expanduser(name)):
        return os.path.expanduser(name)
    if args.source == "hf-mirror":
        os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
        return name
    if args.source == "huggingface":
        return name
    # ModelScope：国内下载快；把模型下到 models-dir/<名字>，再按本地目录加载
    from modelscope import snapshot_download  # noqa: WPS433

    target = os.path.join(os.path.expanduser(args.models_dir), name.split("/")[-1])
    log("ModelScope 下载/校验 %s → %s（第一次会比较久）" % (name, target))
    return snapshot_download(name, local_dir=target)


def pick_device(torch, want):
    if want and want != "auto":
        return want
    if torch.cuda.is_available():
        return "cuda:0"
    mps = getattr(torch.backends, "mps", None)
    if mps is not None and mps.is_available():
        return "mps"
    return "cpu"


def load_model(args):
    import torch  # noqa: WPS433
    from qwen_tts import Qwen3TTSModel  # noqa: WPS433

    device = pick_device(torch, args.device)
    if device.startswith("cuda"):
        dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
    else:
        # CPU / MPS 上半精度容易出噪声或报算子不支持，统一 float32
        dtype = torch.float32
    if args.threads > 0:
        torch.set_num_threads(args.threads)
    path = resolve_model(args)
    attn = "sdpa"
    if device.startswith("cuda"):
        try:
            import flash_attn  # noqa: F401,WPS433

            attn = "flash_attention_2"
        except Exception:  # noqa: BLE001
            attn = "sdpa"
    log("加载 %s（device=%s, dtype=%s, attn=%s）" % (path, device, str(dtype).replace("torch.", ""), attn))
    try:
        model = Qwen3TTSModel.from_pretrained(path, device_map=device, dtype=dtype, attn_implementation=attn)
    except (TypeError, ValueError) as error:
        log("attn_implementation=%s 不被接受（%s），改用默认" % (attn, error))
        model = Qwen3TTSModel.from_pretrained(path, device_map=device, dtype=dtype)
    task = str(getattr(model.model, "tts_model_type", "") or "")
    speakers = []
    try:
        speakers = list(model.get_supported_speakers() or [])
    except Exception:  # noqa: BLE001
        speakers = []
    return model, device, task, speakers


def to_wav_bytes(samples, sr):
    import numpy as np  # noqa: WPS433

    data = np.asarray(samples, dtype=np.float32).reshape(-1)
    data = np.clip(data, -1.0, 1.0)
    pcm = (data * 32767.0).astype("<i2").tobytes()
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(int(sr))
        w.writeframes(pcm)
    return buf.getvalue()


class State:
    model = None
    device = ""
    task = ""
    speakers = []
    name = ""
    api_key = ""
    voices_dir = ""
    lock = threading.Lock()
    # 角色声音：同一段参考音频只提一次特征（key = 路径 + 修改时间 + 原文）
    prompts = {}


def validate_ref_audio(ref_audio):
    """只允许 data: URI 或位于 voices-dir 目录树内的本地文件，防止任意文件读取或 SSRF。"""
    if not ref_audio:
        return ""
    if ref_audio.startswith("data:"):
        idx = ref_audio.find(",")
        if idx < 0 or not ref_audio[idx + 1:].strip():
            raise ValueError("ref_audio data URI 格式无效")
        return ref_audio
    if "://" in ref_audio:
        raise ValueError("ref_audio 不允许直接传网络 URL，请先在语音页上传参考音频")
    target = os.path.realpath(os.path.expanduser(ref_audio))
    if not os.path.isfile(target):
        raise ValueError("参考音频文件不存在")
    if State.voices_dir:
        root = os.path.realpath(os.path.expanduser(State.voices_dir))
        try:
            common = os.path.commonpath([root, target])
        except ValueError:
            common = ""
        if common != root:
            raise ValueError("ref_audio 路径超出允许的角色声音目录")
    return target


def clone_prompt(m, ref_audio, ref_text):
    key = None
    if os.path.isfile(ref_audio):
        key = (ref_audio, os.path.getmtime(ref_audio), ref_text or "")
        if key in State.prompts:
            return State.prompts[key]
    items = m.create_voice_clone_prompt(ref_audio=ref_audio, ref_text=ref_text, x_vector_only_mode=ref_text is None)
    if key is not None:
        if len(State.prompts) > 16:
            State.prompts.clear()
        State.prompts[key] = items
    return items


def synthesize(body):
    text = str(body.get("input") or body.get("text") or "").strip()
    if not text:
        raise ValueError("input 是空的")
    if len(text) > MAX_TEXT:
        raise ValueError("一次最多 %d 字" % MAX_TEXT)
    language = str(body.get("language") or "Auto")
    instruct = str(body.get("instructions") or body.get("instruct") or "").strip() or None
    voice = str(body.get("voice") or "").strip()
    req_task = str(body.get("task_type") or "").strip().lower()
    ref_audio = str(body.get("ref_audio") or "").strip()
    if ref_audio:
        ref_audio = validate_ref_audio(ref_audio)
    if ref_audio and State.task != "base":
        raise ValueError("当前加载的是 %s 模型；角色声音（克隆）要用 Base 模型：在语音页把模型换成 Base 再重启服务" % (State.task or "未知"))
    m = State.model
    with State.lock:  # 一次只跑一条，避免显存 / 内存翻倍
        if State.task == "voice_design":
            if not instruct:
                raise ValueError("VoiceDesign 模型要在「风格」里写一句音色描述")
            wavs, sr = m.generate_voice_design(text=text, language=language, instruct=instruct)
        elif State.task == "base":
            if not ref_audio:
                if instruct or req_task == "voicedesign":
                    raise ValueError("当前加载的是 Base（克隆）模型，不支持「写提示词合成」：请切回 VoiceDesign / CustomVoice 模型并重启本地服务")
                raise ValueError("Base（克隆）模型需要参考音频：在语音页「角色声音」里上传一段并点「用这个声音」")
            ref_text = str(body.get("ref_text") or "").strip() or None
            prompt = clone_prompt(m, ref_audio, ref_text)
            wavs, sr = m.generate_voice_clone(text=text, language=language, voice_clone_prompt=prompt)
        else:
            if req_task == "voicedesign" and not instruct:
                raise ValueError("写提示词合成需要填写声音风格提示词")
            speaker = voice or (State.speakers[0] if State.speakers else "Vivian")
            wavs, sr = m.generate_custom_voice(text=text, language=language, speaker=speaker, instruct=instruct)
    return to_wav_bytes(wavs[0], sr)


class Handler(BaseHTTPRequestHandler):
    server_version = "dsh-qwen3-tts/1"

    def log_message(self, fmt, *a):  # noqa: N802 — 静音默认访问日志
        return

    def _json(self, status, obj):
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):  # noqa: N802
        path = self.path.split("?")[0].rstrip("/")
        if path in ("", "/health", "/v1/health"):
            return self._json(200, {
                "ok": State.model is not None, "loading": State.model is None, "model": State.name, "device": State.device,
                "task": State.task, "speakers": State.speakers,
            })
        if path in ("/v1/audio/voices", "/audio/voices"):
            return self._json(200, {"voices": State.speakers})
        if path in ("/v1/models", "/models"):
            return self._json(200, {"data": [{"id": State.name, "object": "model"}]})
        return self._json(404, {"error": "not found"})

    def _auth_ok(self):
        if not State.api_key:
            return True
        auth = str(self.headers.get("authorization") or "")
        if not auth.lower().startswith("bearer "):
            return False
        token = auth[7:].strip()
        return hmac.compare_digest(token, State.api_key)

    def do_POST(self):  # noqa: N802
        if not self._auth_ok():
            return self._json(401, {"error": "unauthorized"})
        path = self.path.split("?")[0].rstrip("/")
        if path not in ("/v1/audio/speech", "/audio/speech"):
            return self._json(404, {"error": "not found"})
        if State.model is None:
            return self._json(503, {"error": "模型还在加载，稍等再试"})
        try:
            length = int(self.headers.get("content-length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            return self._json(400, {"error": "请求体为空或缺少有效的 Content-Length"})
        if length > MAX_BODY:
            return self._json(413, {"error": "请求体太大（上限 %d MB）" % (MAX_BODY // (1024 * 1024))})
        try:
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            if not isinstance(body, dict):
                raise ValueError("请求体必须是 JSON 对象")
        except Exception as error:  # noqa: BLE001
            return self._json(400, {"error": "请求体不是有效 JSON：%s" % error})
        try:
            audio = synthesize(body)
        except ValueError as error:
            return self._json(400, {"error": str(error)})
        except Exception as error:  # noqa: BLE001
            log(traceback.format_exc(limit=3))
            return self._json(500, {"error": "%s: %s" % (type(error).__name__, error)})
        self.send_response(200)
        self.send_header("content-type", "audio/wav")
        self.send_header("content-length", str(len(audio)))
        self.end_headers()
        self.wfile.write(audio)


def main():
    p = argparse.ArgumentParser(description="Qwen3-TTS OpenAI-compatible local server")
    p.add_argument("--model", default="Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice")
    p.add_argument("--source", default="modelscope", choices=["modelscope", "huggingface", "hf-mirror"])
    p.add_argument("--models-dir", default=os.path.join(os.path.expanduser("~"), ".dsh", "tts-qwen3", "models"))
    p.add_argument("--voices-dir", default=os.path.join(os.path.expanduser("~"), ".dsh", "tts-qwen3", "voices"))
    p.add_argument("--api-key", default=os.environ.get("QWEN3_TTS_API_KEY", ""))
    p.add_argument("--device", default="auto")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8077)
    p.add_argument("--threads", type=int, default=0)
    args = p.parse_args()
    State.api_key = str(args.api_key or "").strip()
    State.voices_dir = str(args.voices_dir or "").strip()
    # 先占端口再加载模型：端口被占马上报错；加载期间 /health 回 loading，页面能看到进度
    try:
        httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    except OSError as error:
        log("端口 %d 用不了：%s" % (args.port, error))
        sys.exit(4)
    State.name = args.model
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    log("端口已就绪 http://%s:%d ，开始加载模型…" % (args.host, args.port))
    try:
        State.model, State.device, State.task, State.speakers = load_model(args)
    except Exception as error:  # noqa: BLE001
        log("模型加载失败：%s: %s" % (type(error).__name__, error))
        log(traceback.format_exc(limit=4))
        httpd.shutdown()
        sys.exit(3)
    log("就绪：http://%s:%d/v1 （task=%s, speakers=%s）" % (args.host, args.port, State.task, ",".join(State.speakers[:12])))
    try:
        threading.Event().wait()
    except KeyboardInterrupt:
        pass

if __name__ == "__main__":
    main()
