# Upstream τ²-bench runs only inside this container (evaluation item #30, TC-30-01).
# Source: https://github.com/sierra-research/tau2-bench at the pinned commit below (MIT licence).
# Only the Python package and the telecom domain data are fetched; nothing of upstream is vendored in the kit.
FROM python:3.12-slim
ARG TAU2_COMMIT=d92229001ad574251e4696545abcae1e74c3edaf
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /opt
RUN git clone --filter=blob:none --no-checkout https://github.com/sierra-research/tau2-bench.git tau2 \
 && cd tau2 \
 && git sparse-checkout init --no-cone \
 && printf '%s\n' '/src/' '/pyproject.toml' '/README.md' '/LICENSE' \
      '/data/tau2/domains/telecom/' '!/data/tau2/domains/telecom/tasks_voice.json' \
      '!/data/tau2/domains/telecom/audio_difficulty.json' '!/data/tau2/domains/telecom/workflows/' \
      > .git/info/sparse-checkout \
 && git checkout --quiet ${TAU2_COMMIT} \
 && git rev-parse HEAD > /opt/tau2-commit.txt \
 && sha256sum data/tau2/domains/telecom/tasks_small.json data/tau2/domains/telecom/tasks.json \
      data/tau2/domains/telecom/db.toml data/tau2/domains/telecom/user_db.toml \
      data/tau2/domains/telecom/main_policy.md data/tau2/domains/telecom/tech_support_manual.md \
      src/tau2/gym/gym_agent.py src/tau2/domains/telecom/tools.py src/tau2/domains/telecom/user_tools.py \
      > /opt/tau2-sha256.txt \
 && rm -rf .git
RUN pip install --no-cache-dir -e '/opt/tau2[gym]'
# Upstream's runtime also needs the English language pack (data/tau2/multilingual/en) at the same commit.
# Kept as its own layer after the package install so that adding it does not repeat the install.
RUN git clone --filter=blob:none --no-checkout https://github.com/sierra-research/tau2-bench.git /tmp/tau2-pack \
 && cd /tmp/tau2-pack \
 && git sparse-checkout init --no-cone \
 && printf '%s\n' '/data/tau2/multilingual/en/' '/data/tau2/multilingual/migration_manifest.json' \
      '/data/tau2/multilingual/telecom-caller-roles.json' > .git/info/sparse-checkout \
 && git checkout --quiet ${TAU2_COMMIT} \
 && test "$(git rev-parse HEAD)" = "$(cat /opt/tau2-commit.txt)" \
 && mkdir -p /opt/tau2/data/tau2/multilingual \
 && cp -R data/tau2/multilingual/. /opt/tau2/data/tau2/multilingual/ \
 && cd /opt/tau2 && sha256sum data/tau2/multilingual/en/pack.yaml data/tau2/multilingual/en/telecom_tasks_en.json \
      data/tau2/multilingual/en/telecom_metadata_en.json >> /opt/tau2-sha256.txt \
 && rm -rf /tmp/tau2-pack
ENV TAU2_DATA_DIR=/opt/tau2/data PYTHONUNBUFFERED=1
WORKDIR /work
EXPOSE 8000
# The bridge server is the kit's own code; it is copied in so the container needs no host mount.
COPY tau_server.py /kit/tau_server.py
CMD ["python", "/kit/tau_server.py"]
