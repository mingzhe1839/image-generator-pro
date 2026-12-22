# Local GPU Restorer

This service is used for local upscaling of 1K, 2K, and 4K images. The Node
server skips an image automatically when it has already reached the selected
target size.

The model files are not included in Git. Put these files in `weights/`:

- `4x_NMKD-Superscale-SP_178000_G.pth` (when `RESTORER_MODEL=nmkd`)
- `GFPGANv1.3.pth` (optional unless face enhancement is enabled)

Create `restorer/.venv` with Python 3.11, install the CUDA 11.8 PyTorch build,
then install `requirements.txt`. The main Node server starts and stops this
service automatically. To run it manually for testing, use:

```powershell
restorer\.venv\Scripts\python.exe -m uvicorn restorer.service:app --host 127.0.0.1 --port 8001
```

The Node app calls `http://127.0.0.1:8001/enhance` automatically when the
service and model weight are present. Set `RESTORER_AUTO_START=false` to turn
off automatic startup. Set `RESTORER_MODEL=anime` to use
`RealESRGAN_x4plus_anime_6B.pth`, or `RESTORER_MODEL=nmkd` to use
`4x_NMKD-Superscale-SP_178000_G.pth`. The default `general` model is the
fallback for photos and realistic faces.
