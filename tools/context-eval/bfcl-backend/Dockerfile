# Image for running the upstream BFCL code (tool backends and official checkers). The upstream checkout
# and this folder are mounted read-only at run time; nothing else of the host is visible to it.
FROM python:3.11-slim@sha256:7032841967d07aa3353905945dc186901c89b6b319c61425f4439f677a4a8a34
# bfcl_eval/eval_checker/multi_turn_eval/func_source_code/math_api.py imports mpmath.
RUN pip install --no-cache-dir mpmath==1.3.0
WORKDIR /work
