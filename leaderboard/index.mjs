// The leaderboard on AWS: a Lambda function behind an API Gateway HTTP API, with DynamoDB.
import { loadEngine } from './engine.mjs';
import { createServer } from './server.mjs';
import { dynamoStore } from './store.mjs';

const answer = createServer({
  engine: await loadEngine(new URL('../site/', import.meta.url)),
  store: dynamoStore(process.env.TABLE),
});

export async function handler({ requestContext, rawPath, queryStringParameters, body, isBase64Encoded }) {
  const reply = await answer({
    method: requestContext.http.method,
    path: rawPath,
    query: queryStringParameters,
    body: isBase64Encoded ? Buffer.from(body, 'base64').toString() : body,
  });
  return {
    statusCode: reply.status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    body: reply.body,
  };
}
