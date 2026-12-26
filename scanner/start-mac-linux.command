#!/bin/sh
cd "$(dirname "$0")" || exit 1
if [ ! -f .venv/ready ]; then
  echo "First run: setting up. This downloads about 500 MB and takes a few minutes."
  command -v python3 >/dev/null || { echo "Python is missing. Install Python 3.12 from https://www.python.org/downloads/ and run this again."; exit 1; }
  python3 -m venv .venv && .venv/bin/python -m pip install -r requirements.txt || exit 1
  touch .venv/ready
fi
exec .venv/bin/python -m scanner_app.server "$@"
