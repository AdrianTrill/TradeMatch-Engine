#!/bin/sh
# Checks the leaderboard's server as AWS runs it: the package itself, in Lambda's own Node.js, with the local version of
# DynamoDB behind it. Both run in Docker, and nothing leaves this machine.
#
#   leaderboard/check-lambda.sh BUILD_DIR     # where tradematch_site and tradematch_leaderboard were built
set -eu

build=$(cd "$1" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
name=tradematch-leaderboard-check

clean() {
  docker rm --force "$name-server" "$name-table" > /dev/null 2>&1 || true
  docker network rm "$name" > /dev/null 2>&1 || true
}
trap clean EXIT
clean

docker network create "$name" > /dev/null
docker run --detach --name "$name-table" --network "$name" --publish 127.0.0.1:8321:8000 \
  amazon/dynamodb-local:3.3.2 > /dev/null
docker run --detach --name "$name-server" --network "$name" --publish 127.0.0.1:8322:8080 \
  --volume "$build/leaderboard:/var/task:ro" --env TABLE=tradematch-leaderboard --env AWS_REGION=eu-north-1 \
  --env AWS_ACCESS_KEY_ID=none --env AWS_SECRET_ACCESS_KEY=none \
  --env "AWS_ENDPOINT_URL_DYNAMODB=http://$name-table:8000" \
  public.ecr.aws/lambda/nodejs:26 leaderboard/index.handler > /dev/null

if ! node "$here/check.mjs" "$build/site" --lambda http://127.0.0.1:8322 http://127.0.0.1:8321; then
  docker logs "$name-server" 2>&1 | tail -n 40
  exit 1
fi
