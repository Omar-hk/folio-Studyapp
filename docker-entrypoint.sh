#!/bin/sh
set -e

DATA_PATH="${DATA_DIR:-/data}"
mkdir -p "$DATA_PATH/uploads"

if [ "$(id -u)" = "0" ]; then
  chown -R node:node "$DATA_PATH"
  exec runuser -u node -- "$@"
fi

exec "$@"
