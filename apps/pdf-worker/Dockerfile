FROM python:3.12-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends qpdf \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY apps/pdf-worker/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY apps/pdf-worker/worker.py .

# Run unprivileged inside ephemeral sandboxed containers
RUN useradd --create-home worker
USER worker

ENTRYPOINT ["python", "worker.py"]
