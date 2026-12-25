FROM python:3.11-slim

WORKDIR /app

# System dependencies agar zaroorat pade
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*

# Dependencies install karein
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Saara project code copy karein
COPY . .

# Pre-build binary spatial snapshot, compressed GeoJSON cache & verify full FastAPI import
RUN python prebuild_cache.py && python -c "import app; print('Docker app import verified')"

# Cloud Run / Azure Container Apps dynamic PORT (default 8080) & lean OpenBLAS threads
ENV PORT=8080
ENV OPENBLAS_NUM_THREADS=1
ENV OMP_NUM_THREADS=1
EXPOSE 8080

CMD exec uvicorn app:app --host 0.0.0.0 --port ${PORT}