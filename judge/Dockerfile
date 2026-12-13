FROM python:3.12-slim
RUN python -m pip install --no-cache-dir numpy==2.2.6
ENV OPENBLAS_NUM_THREADS=1
WORKDIR /candidate
USER 65534
ENTRYPOINT ["python","-I","-B","-u","-c"]
