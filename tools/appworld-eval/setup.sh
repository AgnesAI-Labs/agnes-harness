#!/bin/zsh
# #29 AppWorld eval: installs AppWorld (its own venv) and its data under $AW_HOME. Run once per machine.
#
#   tools/appworld-eval/setup.sh          # from the AGH code copy's root; settings in env.sh
#
# Needs: uv, python3.11, network to PyPI and to AppWorld's S3 bucket (data bundle). Stops if the disk has
# under 15 GB free. Writes nothing outside $AW_HOME except `appworld install`'s ~/.appworld/tests.
set -eu
here=${0:A:h}
. "$here/env.sh"
free_gb=$(df -g "${AW_HOME:h}" 2>/dev/null | awk 'NR==2 {print $4}' || df -k "${AW_HOME:h}" | awk 'NR==2 {print int($4/1048576)}')
echo "free disk: ${free_gb} GB"
if [ "$free_gb" -lt 15 ]; then echo "STOP: under 15 GB free"; exit 3; fi
mkdir -p "$AW_HOME" "$AW_ROOT"
[ -x "$AW_VENV/bin/python" ] || uv venv -p "$AW_PYTHON_BIN" "$AW_VENV"
VIRTUAL_ENV="$AW_VENV" uv pip install "appworld==$AW_VERSION"
export APPWORLD_ROOT="$AW_ROOT"
cd "$AW_ROOT"
"$AW_VENV/bin/appworld" install
[ -d "$AW_ROOT/data/tasks" ] || "$AW_VENV/bin/appworld" download data
"$AW_VENV/bin/python" -c 'import appworld; print("appworld", appworld.__version__)'
ls "$AW_ROOT/data/datasets"
