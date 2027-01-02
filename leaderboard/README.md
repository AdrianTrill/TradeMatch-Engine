# The leaderboard

Once a day, everyone can play the same [duel](../README.md#duels) against Medium, and put the result on that day's board. This folder is the server behind it. It never takes a score from the page. It gets the market and what the player did in it, plays the game again in the same WebAssembly build, and works out the score itself.

| File | What it does |
| --- | --- |
| [server.mjs](server.mjs) | The rules: what can be asked, what is refused, and what is counted |
| [engine.mjs](engine.mjs) | Plays a game again in the engine |
| [names.mjs](names.mjs) | Says which nicknames are fine |
| [store.mjs](store.mjs), [index.mjs](index.mjs) | DynamoDB and AWS Lambda, which the rules know nothing about |
| [local.mjs](local.mjs) | The page and this server on a laptop, without AWS |
| [check.mjs](check.mjs), [check-lambda.sh](check-lambda.sh) | Check it all, first with the table in memory, and then in Lambda's own runtime with the local version of DynamoDB |
| [terraform/](terraform/main.tf) | What runs on AWS |

```bash
# with the site and the server built: the targets tradematch_site and tradematch_leaderboard, in build-wasm
node leaderboard/local.mjs build-wasm/site    # the page with a leaderboard, at http://127.0.0.1:8317/?view=duel
node leaderboard/check.mjs build-wasm/site    # the rules
leaderboard/check-lambda.sh build-wasm        # the package as AWS runs it, in Docker
```

## How it works

```mermaid
flowchart LR
    page["The page<br/>on GitHub Pages"] -- "market, orders, nickname" --> api["API Gateway"]
    api --> server["Lambda<br/>plays the game again"]
    server -- "score" --> table[("DynamoDB")]
    server -- "score and place" --> page
```

| Request | What it does |
| --- | --- |
| `GET /today` | Says what is on today's board, how many players have beaten each level, and which build of the engine the server has |
| `POST /games` | Counts a finished game, without a name |
| `POST /today` | Puts a game on today's market on the board, under a nickname |

**The day's market** is numbered by its date, in UTC. Free play never draws those numbers and its links can't ask for them, so the page lets nobody practise on it. The board stays open for ten minutes after midnight, for games that began before.

**Both sides need the same engine**, since a game comes out the same only on the build it was played on. A build is named after the hash of its WebAssembly. The server refuses games from any other, and the page doesn't let anyone use up their game of the day while the two differ. GitHub deploys both from one build.

**The DynamoDB table is the only state.** A name is entered with one conditional write, so two people can't take it at the same time, and sending the same game twice, as after a lost connection, enters it once.

**Some on the board are the computer's.** Adrian, Cristian, David, and five others fill the places that no person has taken, so that nobody finds an empty board. The page plays them itself ([bots.js](../web/js/bots.js)), with the same engine, and this server knows nothing of them. Each trades by one simple rule, sees what a player sees, and acts as late as a person would. A mark next to their names says that the computer plays them, no count of people has them in it, and when somebody takes the name of one, that one leaves.

**How long it takes.** Lambda plays a game again in about a tenth of a second. After a quiet spell it first takes a third of a second to start.

## What it can't tell

- **Whether a person played.** A score on the board is what those orders really make on that market, to the cent, but a program could have chosen them. The engine runs in the visitor's browser, and everyone can work out the day's market, so somebody could try it a thousand times first, or read out where the price is going. Only a market that the server keeps to itself and sends out second by second would prevent that, and then it would have to play along in every game.
- **Who is who.** One game a day is a rule that the page keeps, for each browser. Somebody with two browsers has two games, and needs two nicknames.
- **How many people there are.** In "beaten by 3 of 11 people", the wins are real, since every game is played again. But whether a player is new is only known to their browser, which could lie.

The games on a board are kept, so one that looks too good can be looked at, and deleted.

## What it keeps

What is on the board: a nickname, what its player did in the game, and what both sides made. DynamoDB deletes it after 90 days. Every other game is counted, and nothing else of it is kept. There are no accounts and no cookies, and nobody's address is stored: API Gateway's access log is off, and the function's log has only its own errors and how long each request took.

## What it costs

With a hundred visitors a day, about a cent a month, all of it for API Gateway. Lambda and DynamoDB give away more than this needs every month, and the table is set to exactly the 25 reads and 25 writes a second that are free, so it can't use more.

What it *could* cost matters more, because anyone can send it requests. API Gateway lets through two a second, and the server plays at most 10,000 games a day again. At Stockholm's prices in January 2027, someone who sends ordinary requests for a whole month, without a pause, costs about $6.50, and someone who makes every one as expensive as it can be, about $4 a day. The leaderboard is then too busy for anyone else, but the rest of the page goes on working.

## Putting it on AWS

This needs [Terraform](https://developer.hashicorp.com/terraform/install), the [AWS command line](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html), and the package, `build-wasm/leaderboard.zip`, which the CMake target `tradematch_leaderboard` makes.

```bash
aws signup                                   # makes an account in the browser; or `aws login`, with one that exists
cd leaderboard/terraform
terraform init
terraform apply                              # shows what it will make, and waits for a yes

gh variable set LEADERBOARD_ROLE --body "$(terraform output -raw deploy_role)"
terraform output -raw address                # goes into the page: <meta name="leaderboard" content="...">
```

From then on, the [Playground workflow](../.github/workflows/playground.yml) updates the function whenever it deploys the page. It has no keys to do that with. AWS trusts the token that GitHub gives to a run on this repository's main branch, and lends it a role that can update this one function's code and nothing else. The function's own role can read and write this one table, and write its log. Terraform keeps its notes on all this in `terraform.tfstate`, which stays on the laptop.

**What an account can cost.** A new one is on AWS's free plan, which charges nothing, and ends after six months or when its $100 of credits are used up. To stay, it has to be upgraded, and can then have a [spend limit](https://docs.aws.amazon.com/accounts/latest/reference/create-spend-limit.html), of $20 a month or more, at which AWS pauses everything before it costs more. It also has only one region, chosen by its owner's country. For most of Europe that is Stockholm, as it is here; for another, pass `-var region=...`, and change it in the workflow too. With `-var email=...`, AWS writes to that address once a month has cost more than a dollar.

## Looking after it

```bash
# what someone did in their game, to play it again
aws dynamodb get-item --region eu-north-1 --table-name tradematch-leaderboard \
  --key '{"board": {"S": "2027-01-02"}, "name": {"S": "their name in lower case"}}' --query Item.record.S --output text

# takes a name off a board
aws dynamodb delete-item --region eu-north-1 --table-name tradematch-leaderboard \
  --key '{"board": {"S": "2027-01-02"}, "name": {"S": "their name in lower case"}}'

# takes everything off AWS again, boards included
cd leaderboard/terraform && terraform destroy
```

To stop it at once and keep the boards, press **Throttle** on the function's page in the Lambda console. The page then says that the leaderboard can't be reached, and everything else on it goes on working.
