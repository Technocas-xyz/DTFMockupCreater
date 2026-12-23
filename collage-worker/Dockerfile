FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY worker ./worker
RUN useradd -u 10002 -m worker && mkdir -p /data && chown worker /data
USER worker
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD python -c "import sys; from worker.main import healthcheck; sys.exit(healthcheck())"
CMD ["python", "-m", "worker.main"]
