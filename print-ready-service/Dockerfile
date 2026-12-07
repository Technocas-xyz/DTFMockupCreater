FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    MODEL_DIR=/app/models \
    PROFILE_DIR=/app/profiles \
    DATA_DIR=/data

RUN apt-get update \
 && apt-get install -y --no-install-recommends curl libglib2.0-0 \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# CPU-only PyTorch: this server has no GPU. torchvision must come from the
# same CPU index as torch: spandrel depends on it, and a torchvision pulled
# from PyPI is built for a different torch, which fails at model load with
# "operator torchvision::nms does not exist".
RUN pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu
COPY requirements.txt .
RUN pip install -r requirements.txt
# Fail the build here, not at the first job, if torch and torchvision disagree.
RUN python -c "import torch, torchvision, spandrel; torchvision.ops.nms(torch.zeros((1,4)), torch.zeros(1), 0.5); print('torch', torch.__version__, 'torchvision', torchvision.__version__)"

# Model weights are baked into the image so the service never downloads at
# runtime. Real-ESRGAN is required; SwinIR is optional (restoration falls back
# to OpenCV if it is missing).
RUN mkdir -p /app/models \
 && curl -fsSL -o /app/models/realesr-general-x4v3.pth \
      https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesr-general-x4v3.pth \
 && curl -fsSL -o /app/models/realesr-general-wdn-x4v3.pth \
      https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesr-general-wdn-x4v3.pth \
 && (curl -fsSL -o /app/models/swinir-color-jpeg-car.pth \
      https://github.com/JingyunLiang/SwinIR/releases/download/v0.0/006_colorCAR_DFWB_s126w7_SwinIR-M_jpeg40.pth \
     || (rm -f /app/models/swinir-color-jpeg-car.pth; echo "SwinIR weights not downloaded; OpenCV restoration only"))

COPY app ./app

RUN useradd --create-home --uid 10001 worker \
 && mkdir -p /data /app/profiles \
 && chown -R worker /data
USER worker

EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD curl -fs http://localhost:8000/health || exit 1

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]
