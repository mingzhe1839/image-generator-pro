"""Local GPU image restorer service for Image Generator Pro.

This is intentionally a small API wrapper around the models used by
Motasaith/ai-image-restorer. It accepts one image and returns a PNG.
"""
import os
import threading
from pathlib import Path

import cv2
import numpy as np
import torch
from fastapi import FastAPI, File, HTTPException, Query, UploadFile
from fastapi.responses import Response
from basicsr.archs.rrdbnet_arch import RRDBNet
from realesrgan import RealESRGANer
from gfpgan import GFPGANer

ROOT = Path(__file__).resolve().parent
WEIGHTS = Path(os.getenv("RESTORER_WEIGHTS", str(ROOT / "weights")))
# tile=0 disables tiling (faster only when VRAM is plentiful); 200 is a safe
# default for a 6 GB GPU like the RTX 3060.
TILE = max(0, int(os.getenv("RESTORER_TILE", "200")))
DEVICE = torch.device("cuda" if torch.cuda.is_available() else "cpu")
ENABLE_FACE = os.getenv("RESTORER_FACE_ENHANCE", "false").lower() == "true"
MODEL_KIND = os.getenv("RESTORER_MODEL", "general").lower()
if MODEL_KIND not in {"general", "anime", "nmkd"}:
    MODEL_KIND = "general"
app = FastAPI(title="Image Generator Local Restorer")
restorer = None
INFER_LOCK = threading.Lock()
MAX_UPLOAD_BYTES = int(os.getenv("RESTORER_MAX_UPLOAD_MB", "50")) * 1024 * 1024


def load_models():
    global restorer
    if restorer is not None:
        return restorer
    esrgan_name = {
        "anime": "RealESRGAN_x4plus_anime_6B.pth",
        "nmkd": "4x_NMKD-Superscale-SP_178000_G.pth",
    }.get(MODEL_KIND, "RealESRGAN_x4plus.pth")
    esrgan_path = WEIGHTS / esrgan_name
    gfpgan_path = WEIGHTS / "GFPGANv1.3.pth"
    if not esrgan_path.exists():
        raise RuntimeError(f"缺少模型权重: {esrgan_path}")
    model = RRDBNet(
        num_in_ch=3, num_out_ch=3, num_feat=64,
        num_block=6 if MODEL_KIND == "anime" else 23,
        num_grow_ch=32, scale=4
    )
    model_path = esrgan_path
    if MODEL_KIND == "nmkd":
        # NMKD uses the older sequential key names. Convert them to the
        # BasicSR RRDBNet names expected by RealESRGANer, once per install.
        normalized_path = WEIGHTS / ".nmkd-superscale.rrdb.params.pth"
        if not normalized_path.exists():
            checkpoint = torch.load(esrgan_path, map_location="cpu")
            if "params" in checkpoint or "params_ema" in checkpoint:
                state = checkpoint.get("params_ema", checkpoint.get("params"))
            else:
                state = checkpoint
            converted = {}
            for key, value in state.items():
                parts = key.split('.')
                if key.startswith('model.0.'):
                    target = 'conv_first.' + key[len('model.0.'):]
                elif key.startswith('model.1.sub.'):
                    sub_index = int(parts[3])
                    if sub_index == 23:
                        target = 'conv_body.' + '.'.join(parts[4:])
                    else:
                        # model.1.sub.0.RDB1.conv1.0.weight ->
                        # body.0.rdb1.conv1.weight
                        target = f"body.{sub_index}.{parts[4].lower()}.{parts[5]}." + '.'.join(parts[7:])
                else:
                    layer_map = {'model.3': 'conv_up1', 'model.6': 'conv_up2', 'model.8': 'conv_hr', 'model.10': 'conv_last'}
                    prefix = next((p for p in layer_map if key.startswith(p + '.')), None)
                    if not prefix:
                        continue
                    target = layer_map[prefix] + key[len(prefix):]
                converted[target] = value
            tmp_path = WEIGHTS / ".nmkd-superscale.rrdb.params.pth.tmp"
            torch.save({'params': converted}, tmp_path)
            os.replace(tmp_path, normalized_path)
        model_path = normalized_path
    upsampler = RealESRGANer(
        scale=4,
        model_path=str(model_path),
        model=model,
        tile=TILE,
        tile_pad=10,
        pre_pad=0,
        half=DEVICE.type == "cuda",
        device=DEVICE,
    )
    face = None
    if ENABLE_FACE and gfpgan_path.exists():
        face = GFPGANer(
            model_path=str(gfpgan_path),
            upscale=4,
            arch="clean",
            channel_multiplier=2,
            bg_upsampler=upsampler,
        )
    restorer = (upsampler, face)
    print(f"Restorer ready on {DEVICE}; model={MODEL_KIND}; tile={TILE}; face={'on' if face else 'off'}", flush=True)
    return restorer


@app.get("/health")
def health():
    return {"ok": True, "device": str(DEVICE), "model": MODEL_KIND, "tile": TILE, "models_loaded": restorer is not None}


@app.post("/enhance")
def enhance(file: UploadFile = File(...), face_enhance: bool = Query(False)):
    if not file.content_type or not file.content_type.startswith("image/"):
        raise HTTPException(status_code=400, detail="只支持图片文件")
    raw = file.file.read(MAX_UPLOAD_BYTES + 1)
    if len(raw) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="图片过大")
    image = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR)
    if image is None:
        raise HTTPException(status_code=400, detail="无法读取图片")
    try:
        with INFER_LOCK:
            upsampler, face = load_models()
            if face_enhance and face is not None:
                _, _, output = face.enhance(image, has_aligned=False, only_center_face=False, paste_back=True)
            else:
                output, _ = upsampler.enhance(image, outscale=4)
            ok, encoded = cv2.imencode(".png", output)
            if not ok:
                raise RuntimeError("PNG 编码失败")
            return Response(content=encoded.tobytes(), media_type="image/png")
    except RuntimeError as exc:
        if "out of memory" in str(exc).lower() and torch.cuda.is_available():
            torch.cuda.empty_cache()
            raise HTTPException(status_code=503, detail="显存不足，请稍后重试或调小 RESTORER_TILE") from exc
        raise HTTPException(status_code=500, detail=str(exc)) from exc


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host=os.getenv("RESTORER_HOST", "127.0.0.1"), port=int(os.getenv("RESTORER_PORT", "8001")))
