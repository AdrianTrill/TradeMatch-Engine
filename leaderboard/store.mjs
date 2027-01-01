// What the leaderboard keeps, in one DynamoDB table with a row for each
//   - name on a day's board: board 2027-01-02, name ana, with the game and what both sides made;
//   - day: board days, name 2027-01-02, with how many players its board has, and how many games were played again on it;
//   - level: board levels, name easy, with how many games and players there were, and how many won.
// An index sorts every board by what its players made. What belongs to a day expires, and DynamoDB deletes it.
import {
  DynamoDBClient, GetItemCommand, PutItemCommand, QueryCommand, UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';

const KEPT = 90 * 86_400;  // seconds
const INDEX = 'by_money';
const COUNTS = ['games', 'wins', 'players', 'winners'];

const number = (value) => ({ N: String(value) });
const string = (value) => ({ S: value });
const expiry = (day) => number(Date.parse(day) / 1000 + KEPT);

export function dynamoStore(table, client = new DynamoDBClient()) {
  // The rows of a query, over as many requests as it takes.
  async function query(asked) {
    const rows = { items: [], count: 0 };
    let from;
    do {
      const reply = await client.send(new QueryCommand({
        TableName: table, ConsistentRead: true, ExclusiveStartKey: from, ...asked,
      }));
      rows.items.push(...reply.Items ?? []);
      rows.count += reply.Count;
      from = asked.Limit ? undefined : reply.LastEvaluatedKey;
    } while (from);
    return rows;
  }

  const rowOf = (day) => ({ board: string('days'), name: string(day) });

  // Adds one to a day's 'games' or 'players', if `condition` allows it.
  const addTo = (day, what, { values, ...condition } = {}) => client.send(new UpdateItemCommand({
    TableName: table,
    Key: rowOf(day),
    UpdateExpression: `SET expires = :expires ADD ${what} :one`,
    ExpressionAttributeValues: { ':expires': expiry(day), ':one': number(1), ...values },
    ...condition,
  }));

  const onBoard = (day) => ({
    IndexName: INDEX,
    KeyConditionExpression: 'board = :board',
    ExpressionAttributeValues: { ':board': string(day) },
  });

  return {
    // Counts a game toward the day's work, unless that would be more than `most`.
    async spend(day, most) {
      try {
        await addTo(day, 'games', {
          ConditionExpression: 'attribute_not_exists(games) OR games < :most', values: { ':most': number(most) },
        });
        return true;
      } catch (error) {
        if (error.name === 'ConditionalCheckFailedException') {
          return false;
        }
        throw error;
      }
    },

    async count(level, { won, newPlayer, newWinner }) {
      await client.send(new UpdateItemCommand({
        TableName: table,
        Key: { board: string('levels'), name: string(level) },
        UpdateExpression: 'ADD games :one, wins :won, players :player, winners :winner',
        ExpressionAttributeValues: {
          ':one': number(1), ':won': number(Number(won)), ':player': number(Number(newPlayer)),
          ':winner': number(Number(newWinner)),
        },
      }));
    },

    // How people have done against each level that somebody has played.
    async levels() {
      const { items } = await query({
        KeyConditionExpression: 'board = :board', ExpressionAttributeValues: { ':board': string('levels') },
      });
      return Object.fromEntries(items.map((row) =>
        [row.name.S, Object.fromEntries(COUNTS.map((count) => [count, Number(row[count].N)]))]));
    },

    // Puts a game on a day's board, and returns whether that worked: a name is there only once. The same game again is
    // somebody whose connection broke before they got the answer.
    async enter(day, { name, made, ai, record }) {
      try {
        await client.send(new PutItemCommand({
          TableName: table,
          Item: {
            board: string(day), name: string(name.toLowerCase()), shown: string(name), made: number(made),
            ai: number(ai), record: string(record), expires: expiry(day),
          },
          ConditionExpression: 'attribute_not_exists(board)',
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        }));
        await addTo(day, 'players');
        return true;
      } catch (error) {
        if (error.name === 'ConditionalCheckFailedException') {
          return error.Item?.record.S === record;
        }
        throw error;
      }
    },

    // A day's first places, best first, and how many players there are. This is what every visitor asks for, so it must
    // cost the same however many that is.
    async board(day, places) {
      const [top, counted] = await Promise.all([
        query({ ...onBoard(day), ScanIndexForward: false, Limit: places }),
        client.send(new GetItemCommand({ TableName: table, Key: rowOf(day), ConsistentRead: true })),
      ]);
      return {
        players: Number(counted.Item?.players?.N ?? 0),
        top: top.items.map((row) => ({ name: row.shown.S, made: Number(row.made.N), ai: Number(row.ai.N) })),
      };
    },

    // How many made more than this on a day.
    async ahead(day, made) {
      const { count } = await query({
        ...onBoard(day),
        KeyConditionExpression: 'board = :board AND made > :made',
        ExpressionAttributeValues: { ':board': string(day), ':made': number(made) },
        Select: 'COUNT',
        ConsistentRead: false,  // for half the price: it may miss who has come in just now
      });
      return count;
    },
  };
}
