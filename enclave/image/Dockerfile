# The image of the staging server. Built twice in CI, which compares the digests
# (.github/workflows/enclave-image.yml). Build context: the repo root.
#
# Everything from outside is fixed: base images by digest, packages by hash
# (*.lock), crates by Cargo.lock, the model by checksum.

FROM rust:1.98.1-slim-trixie@sha256:4cd829461bd5c4d511c32e269da9cb8929223b666519d8004e35fc8d1d771ab7 AS rust

FROM python:3.12-trixie@sha256:6a5147c10864953ec4f0bfb231392018cf6eef451f6226a1355f8009864d4a31 AS build
ARG SOURCE_DATE_EPOCH
COPY --from=rust /usr/local/cargo /usr/local/cargo
COPY --from=rust /usr/local/rustup /usr/local/rustup
# RUSTUP_TOOLCHAIN: the toolchain file of the crate also asks for wasm, not needed here.
ENV PATH=/usr/local/cargo/bin:/usr/local/bin:/usr/bin:/bin \
    CARGO_HOME=/usr/local/cargo RUSTUP_HOME=/usr/local/rustup RUSTUP_TOOLCHAIN=1.98.1 \
    PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_ROOT_USER_ACTION=ignore PYTHONDONTWRITEBYTECODE=1

WORKDIR /src
COPY enclave/image/build.lock enclave/image/run.lock ./
RUN pip install --require-hashes --only-binary :all: -r build.lock
RUN pip install --require-hashes --only-binary :all: --no-deps --no-compile --target /out/app/lib -r run.lock

# The two folders of the cache of huggingface_hub, as it looks without a network.
ENV MODEL=/out/app/hf/hub/models--onnx-community--harrier-oss-v1-270m-ONNX/snapshots/d59c919d0159aea2c19ed7d04288fcdd048d0f9c \
    MODEL_URL=https://huggingface.co/onnx-community/harrier-oss-v1-270m-ONNX/resolve/d59c919d0159aea2c19ed7d04288fcdd048d0f9c
ADD --checksum=sha256:5366f9919a82aaeceb6707bf218c5769f414d60f5dbaf781fa07e5465487fd7c ${MODEL_URL}/config.json ${MODEL}/config.json
ADD --checksum=sha256:ec95be298bea26f90370854faa650744c9fb0a04ca5e5ff95dd3913393ac5e45 ${MODEL_URL}/tokenizer.json ${MODEL}/tokenizer.json
ADD --checksum=sha256:135405f3479eaebc473e2e78593f2195c7598948a215ee748758def426b30f59 ${MODEL_URL}/tokenizer_config.json ${MODEL}/tokenizer_config.json
ADD --checksum=sha256:228dca2603b907d673dd99cf89c309c0ca68baeed127416a5e027a48e62b0f49 ${MODEL_URL}/onnx/model_q4.onnx ${MODEL}/onnx/model_q4.onnx
ADD --checksum=sha256:b5a15487360f5341659480ae4b5ad60028d5f865bd329196ec8d5708bbed3118 ${MODEL_URL}/onnx/model_q4.onnx_data ${MODEL}/onnx/model_q4.onnx_data

# The modes of a checkout differ from computer to computer, and wheels keep them.
COPY rust/totalreclaw-core rust/totalreclaw-core
RUN chmod -R u=rwX,go=rX rust && cd rust/totalreclaw-core && maturin build --release --locked --features python-extension -i python3.12 --out /wheels
COPY python python
COPY enclave enclave
RUN chmod -R u=rwX,go=rX python enclave \
    && pip wheel --no-build-isolation --no-deps --wheel-dir /wheels ./python ./enclave \
    && pip install --no-index --no-deps --no-compile --target /out/app/lib /wheels/*.whl

# - The list of crates that maturin adds has a random id.
# - No command of a package is used; the image starts "python -m".
# - pip check: the packages fit together, so the lock file is not behind pyproject.toml.
RUN cd /out/app/lib && rm -rf bin totalreclaw_core-*.dist-info/sboms \
    && sed -i '/\/sboms\//d' totalreclaw_core-*.dist-info/RECORD \
    && PYTHONPATH=/out/app/lib python -m pip check \
    && install -d -m 700 /data/data \
    && chmod -R u=rwX,go=rX /out \
    && find /out /data -exec touch --no-dereference --date=@${SOURCE_DATE_EPOCH} {} +

FROM python:3.12-slim-trixie@sha256:df5f432ededef71dda688441d1e57f631b2427541ac6cce5cf65da41745d3f76
COPY --from=build /out/ /
COPY --from=build --chown=10001:10001 /data/ /
# ORT_DISABLE_TELEMETRY: onnxruntime reports its use to Microsoft by default.
ENV PYTHONPATH=/app/lib PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PYTHONNOUSERSITE=1 HOME=/tmp \
    HF_HOME=/app/hf HF_HUB_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1 ORT_DISABLE_TELEMETRY=1
USER 10001:10001
WORKDIR /app
CMD ["python", "-m", "totalreclaw_enclave"]
