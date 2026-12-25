#!/bin/sh
[ "$(curl -s -m 5 "http://127.0.0.1:$PORT/health")" = ok ] || { echo "nothing answers ok on /health"; exit 1; }
pid=$(lsof -nP -t -iTCP:"$PORT" -sTCP:LISTEN | head -1)
lsof -a -p "$pid" -d cwd -Fn | grep -q "^n$(pwd -P)" || { echo "the server on the port is not this project's"; exit 1; }
